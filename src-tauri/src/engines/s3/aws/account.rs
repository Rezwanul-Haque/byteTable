//! Block public access for the whole account. It overrules every bucket, and is
//! not part of the S3 API: it is asked at `s3-control`, by account number, which
//! STS tells. Two signed requests, so no further AWS client is needed.
//!
//! Any refusal means "not known": many keys may not ask.

use std::time::SystemTime;

use aws_credential_types::Credentials;
use aws_sigv4::http_request::{
    sign, PayloadChecksumKind, SignableBody, SignableRequest, SigningSettings,
};
use aws_sigv4::sign::v4;
use aws_smithy_runtime_api::client::identity::Identity;

/// The text of the first `<tag>` in an answer.
fn text<'x>(xml: &'x str, tag: &str) -> Option<&'x str> {
    let (_, rest) = xml.split_once(&format!("<{tag}>"))?;
    Some(rest.split_once("</")?.0.trim())
}

struct Request<'a> {
    method: &'a str,
    service: &'a str,
    url: String,
    header: (&'a str, &'a str),
    body: &'static str,
}

async fn ask(credentials: &Credentials, region: &str, r: Request<'_>) -> Option<String> {
    let mut settings = SigningSettings::default();
    settings.payload_checksum_kind = PayloadChecksumKind::XAmzSha256;
    let identity: Identity = credentials.clone().into();
    let params = v4::SigningParams::builder()
        .identity(&identity)
        .region(region)
        .name(r.service)
        .time(SystemTime::now())
        .settings(settings)
        .build()
        .ok()?
        .into();
    let body = SignableBody::Bytes(r.body.as_bytes());
    let headers = std::iter::once(r.header);
    let request = SignableRequest::new(r.method, &r.url, headers, body).ok()?;
    let (signed, _) = sign(request, &params).ok()?.into_parts();
    let method = reqwest::Method::from_bytes(r.method.as_bytes()).ok()?;
    let mut out = reqwest::Client::new()
        .request(method, &r.url)
        .header(r.header.0, r.header.1)
        .body(r.body);
    for (name, value) in signed.headers() {
        out = out.header(name, value);
    }
    let answer = out.send().await.ok()?;
    match answer.status().is_success() {
        true => answer.text().await.ok(),
        false => None,
    }
}

pub(super) async fn public_access_blocked(credentials: &Credentials, region: &str) -> Option<bool> {
    let domain = match region.starts_with("cn-") {
        true => "amazonaws.com.cn",
        false => "amazonaws.com",
    };
    let who = ask(
        credentials,
        region,
        Request {
            method: "POST",
            service: "sts",
            url: format!("https://sts.{region}.{domain}/"),
            header: ("content-type", "application/x-www-form-urlencoded"),
            body: "Action=GetCallerIdentity&Version=2011-06-15",
        },
    )
    .await?;
    // It becomes part of a host name.
    let account = text(&who, "Account").filter(|a| a.bytes().all(|b| b.is_ascii_digit()))?;
    let answer = ask(
        credentials,
        region,
        Request {
            method: "GET",
            service: "s3",
            url: format!(
                "https://{account}.s3-control.{region}.{domain}/v20180820/configuration/publicAccessBlock"
            ),
            header: ("x-amz-account-id", account),
            body: "",
        },
    )
    .await?;
    Some(blocks(&answer))
}

/// The one of the four settings that makes a public policy count for nothing.
fn blocks(xml: &str) -> bool {
    text(xml, "RestrictPublicBuckets").is_some_and(|v| v.eq_ignore_ascii_case("true"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_account_number_and_the_block_are_read_from_the_answers() {
        let who = "<GetCallerIdentityResponse><Account>123456789012</Account></GetCallerIdentityResponse>";
        assert_eq!(text(who, "Account"), Some("123456789012"));
        let of = |v: &str| {
            blocks(&format!(
                "<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls>\
                 <RestrictPublicBuckets>{v}</RestrictPublicBuckets></PublicAccessBlockConfiguration>"
            ))
        };
        assert!(of("TRUE") && of("true") && !of("false"));
        assert!(!blocks("<Error/>"));
    }
}
