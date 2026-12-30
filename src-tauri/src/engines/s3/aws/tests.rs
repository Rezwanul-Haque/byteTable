//! The adapter with a transport that answers from here and writes down where each
//! request went. It is not AWS: what it proves is which region each request goes
//! to, and what is made of the answers.

use std::io::Write;
use std::sync::{Arc, Mutex};

use aws_smithy_runtime_api::client::http::{
    http_client_fn, HttpConnector, HttpConnectorFuture, SharedHttpConnector,
};
use aws_smithy_runtime_api::client::orchestrator::{HttpRequest, HttpResponse};
use aws_smithy_types::body::SdkBody;

use super::*;
use crate::features::object_store::application::{self as app, Conn, RuleKind};
use crate::shared::object_store::{BucketAccess, NewBucket, PublicBlock, RestoreSpeed};

type Log = Arc<Mutex<Vec<String>>>;

#[derive(Debug, Clone)]
struct Fake(Log);

const OPEN_POLICY: &str = r#"{"Statement":[{"Effect":"Allow","Principal":"*","Action":"s3:GetObject","Resource":"arn:aws:s3:::BUCKET/*"}]}"#;

fn answer(method: &str, bucket: &str, host: &str, query: &str) -> (u16, String, bool) {
    let ok = |s: &str| (200, s.to_string(), false);
    let fail = |status, code: &str| (status, format!("<Error><Code>{code}</Code></Error>"), false);
    let is = |q: &str| {
        query
            .split('&')
            .any(|p| p == q || p.starts_with(&format!("{q}=")))
    };
    if bucket.is_empty() {
        return ok("<ListAllMyBucketsResult><Buckets>\
             <Bucket><Name>photos</Name><BucketRegion>eu-west-1</BucketRegion></Bucket>\
             <Bucket><Name>site</Name></Bucket></Buckets></ListAllMyBucketsResult>");
    }
    if method == "HEAD" && query.is_empty() && !host.contains("us-west-2") {
        // Any region but its own: the header names the right one.
        return (301, String::new(), true);
    }
    match () {
        _ if is("publicAccessBlock") && method == "GET" => match bucket {
            "site" => fail(404, "NoSuchPublicAccessBlockConfiguration"),
            _ => ok("<PublicAccessBlockConfiguration><BlockPublicAcls>true</BlockPublicAcls>\
                 <IgnorePublicAcls>true</IgnorePublicAcls><BlockPublicPolicy>true</BlockPublicPolicy>\
                 <RestrictPublicBuckets>true</RestrictPublicBuckets></PublicAccessBlockConfiguration>"),
        },
        _ if is("lifecycle") && method == "GET" => fail(404, "NoSuchLifecycleConfiguration"),
        _ if is("policy") => ok(&OPEN_POLICY.replace("BUCKET", bucket)),
        _ if is("versioning") && host.contains("me-south-1") => fail(403, "InvalidAccessKeyId"),
        _ if is("list-type") => ok("<ListBucketResult><Contents><Key>a.gz</Key><Size>3</Size>\
             <StorageClass>DEEP_ARCHIVE</StorageClass><RestoreStatus>\
             <IsRestoreInProgress>false</IsRestoreInProgress>\
             <RestoreExpiryDate>2030-01-01T00:00:00Z</RestoreExpiryDate></RestoreStatus></Contents>\
             <Contents><Key>b.gz</Key><Size>3</Size><StorageClass>GLACIER</StorageClass></Contents>\
             </ListBucketResult>"),
        _ => ok(""),
    }
}

impl HttpConnector for Fake {
    fn call(&self, request: HttpRequest) -> HttpConnectorFuture {
        let uri = request.uri().to_string();
        let rest = uri.split_once("://").unwrap().1.to_string();
        let (host, path) = rest.split_once('/').unwrap_or((&rest, ""));
        let bucket = host.split_once(".s3.").map_or("", |(b, _)| b);
        let query = path.split_once('?').map_or("", |(_, q)| q);
        let query = query
            .split('&')
            .filter(|p| !p.starts_with("x-id"))
            .collect::<Vec<_>>()
            .join("&");
        let method = request.method().to_string();
        let mut line = format!("{method} {host}/{path}");
        for (name, value) in request.headers() {
            if name.starts_with("x-amz-") || name == "content-md5" {
                line.push_str(&format!(" {name}:{value}"));
            }
        }
        if let Some(body) = request.body().bytes() {
            line.push_str(&String::from_utf8_lossy(body));
        }
        self.0.lock().unwrap().push(line);
        let is_object = !path.split('?').next().unwrap_or("").is_empty();
        let (status, body, elsewhere) = match (method.as_str(), is_object) {
            ("HEAD", true) => (200, String::new(), false),
            ("PUT" | "POST", true) => (200, "<CopyObjectResult/>".into(), false),
            _ => answer(&method, bucket, host, &query),
        };
        let mut response = HttpResponse::new(status.try_into().unwrap(), SdkBody::from(body));
        let headers = response.headers_mut();
        if elsewhere {
            headers.insert(
                "x-amz-bucket-region",
                match bucket {
                    "far" => "me-south-1",
                    _ => "us-west-2",
                },
            );
        }
        if is_object {
            headers.insert("etag", "\"e\"");
            headers.insert("x-amz-storage-class", "DEEP_ARCHIVE");
            headers.insert("x-amz-restore", "ongoing-request=\"true\"");
        }
        HttpConnectorFuture::ready(Ok(response))
    }
}

fn params(auth: DynamoAuth) -> ConnectionParams {
    ConnectionParams::S3 {
        region: "eu-central-1".into(),
        auth,
        endpoint: None,
        buckets: Vec::new(),
    }
}

fn fake() -> (Conn, Log) {
    let log = Log::default();
    let connector = SharedHttpConnector::new(Fake(Arc::clone(&log)));
    let keys = DynamoAuth::Keys {
        access_key_id: "AKIA".into(),
    };
    let mut setup = Setup::new(&params(keys), Some(&ConnectSecret::new("secret"))).unwrap();
    setup.http = http_client_fn(move |_, _| connector.clone());
    (Arc::new(setup.connection()), log)
}

fn went(log: &Log, what: &str) -> Vec<String> {
    let log = log.lock().unwrap();
    log.iter().filter(|l| l.contains(what)).cloned().collect()
}

#[tokio::test]
async fn every_bucket_is_asked_in_its_own_region() {
    let (conn, log) = fake();
    let rows = app::buckets(&conn).await.unwrap();
    let place = |name: &str| {
        let row = rows.iter().find(|r| r.info.name == name).unwrap();
        row.flags.place.clone().unwrap()
    };
    // One region came with the listing, the other from the redirect.
    assert_eq!(
        (place("photos"), place("site")),
        ("eu-west-1".into(), "us-west-2".into())
    );
    assert_eq!(went(&log, "HEAD photos").len(), 0);
    let log = log.lock().unwrap();
    for line in log.iter().filter(|l| !l.starts_with("HEAD")) {
        if line.contains("photos.s3.") {
            assert!(line.contains("photos.s3.eu-west-1.amazonaws.com"), "{line}");
        } else if line.contains("site.s3.") {
            assert!(line.contains("site.s3.us-west-2.amazonaws.com"), "{line}");
        } else {
            assert!(line.contains("s3.eu-central-1.amazonaws.com"), "{line}");
        }
    }
}

#[tokio::test]
async fn a_link_points_at_the_buckets_region() {
    let (conn, _) = fake();
    let link = conn.presign("site", "a b.txt", 60).await.unwrap();
    assert!(
        link.starts_with("https://site.s3.us-west-2.amazonaws.com/a%20b.txt?"),
        "{link}"
    );
}

#[tokio::test]
async fn a_bucket_is_public_only_without_the_block() {
    let (conn, _) = fake();
    let held = conn.bucket_flags("photos").await;
    assert_eq!(
        (held.block, held.access),
        (Some(PublicBlock::On), BucketAccess::Private)
    );
    assert!(!held.open && held.open_behind_block);
    let open = conn.bucket_flags("site").await;
    assert_eq!(
        (open.block, open.access),
        (Some(PublicBlock::Off), BucketAccess::PublicRead)
    );
    assert!(open.open && !open.open_behind_block);
    assert!(app::set_public(&conn, "photos", true, false).await.is_err());
}

#[tokio::test]
async fn a_region_that_is_not_turned_on_says_so() {
    let (conn, _) = fake();
    let flags = conn.bucket_flags("far").await;
    assert!(flags.problem.unwrap().contains("me-south-1"));
}

#[tokio::test]
async fn archives_are_seen_and_asked_back() {
    let (conn, log) = fake();
    let page = app::list(&conn, "photos", "", "", None, false)
        .await
        .unwrap();
    let restore = page.objects[0].entry.restore.clone().unwrap();
    assert!(!restore.ongoing && restore.until.is_some());
    assert!(page.objects[1].entry.restore.is_none());
    assert_eq!(
        went(&log, "x-amz-optional-object-attributes:RestoreStatus").len(),
        1
    );
    assert!(
        conn.head("photos", "a.gz", None)
            .await
            .unwrap()
            .restore
            .unwrap()
            .ongoing
    );

    let fast = app::restore(&conn, "photos", "a.gz", 7, RestoreSpeed::Expedited).await;
    assert!(matches!(fast, Err(AppError::Invalid(_))));
    assert!(went(&log, "?restore").is_empty());
    app::restore(&conn, "photos", "a.gz", 7, RestoreSpeed::Bulk)
        .await
        .unwrap();
    let sent = went(&log, "?restore");
    assert!(sent[0].contains("<Days>7</Days>") && sent[0].contains("<Tier>Bulk</Tier>"));
}

#[tokio::test]
async fn a_new_bucket_is_made_in_the_region_that_was_picked() {
    let (conn, log) = fake();
    for (name, place) in [
        ("one", Some("eu-west-1")),
        ("two", None),
        ("three", Some("us-east-1")),
    ] {
        let bucket = NewBucket {
            name: name.into(),
            versioning: false,
            lock: false,
            place: place.map(str::to_string),
        };
        app::create_bucket(&conn, bucket, None).await.unwrap();
    }
    let one = &went(&log, "PUT one.")[0];
    assert!(one.contains("one.s3.eu-west-1.") && one.contains(">eu-west-1</LocationConstraint>"));
    let two = &went(&log, "PUT two.")[0];
    assert!(two.contains("two.s3.eu-central-1.") && two.contains(">eu-central-1</"));
    // S3 refuses its oldest region by name.
    assert!(!went(&log, "PUT three.")[0].contains("LocationConstraint"));
}

#[tokio::test]
async fn uploads_carry_a_checksum_for_object_lock() {
    let (conn, log) = fake();
    conn.put_folder("photos", "a/").await.unwrap();
    assert!(went(&log, "PUT photos")[0].contains("content-md5:1B2M2Y8AsgTpgAmY7PhCfg=="));
    let mut file = tempfile::NamedTempFile::new().unwrap();
    file.write_all(b"hello").unwrap();
    let slice = crate::shared::object_store::FileSlice {
        path: file.path().into(),
        offset: 0,
        len: 5,
        sent: Arc::default(),
    };
    conn.put_file("photos", "h.txt", "text/plain", &slice)
        .await
        .unwrap();
    assert_eq!(went(&log, "content-md5:XUFAKrxLKna5cZ2REBfFkg==").len(), 1);
}

#[tokio::test]
async fn the_block_is_one_switch_over_four_settings() {
    let (conn, log) = fake();
    conn.set_public_block("photos", false).await.unwrap();
    let sent = &went(&log, "PUT photos")[0];
    assert_eq!(sent.matches(">false<").count(), 4, "{sent}");
    let class = Some("GLACIER_IR");
    app::add_rule(&conn, "photos", RuleKind::Class, 90, "p/", class)
        .await
        .unwrap();
    let rule = &went(&log, "PUT photos")[1];
    assert!(
        rule.contains("<Days>90</Days>") && rule.contains(">GLACIER_IR<"),
        "{rule}"
    );
    assert!(conn.set_quota("photos", Some(1)).await.is_err());
}

#[test]
fn a_token_travels_with_its_secret() {
    assert_eq!(split_secret("key"), ("key", None));
    assert_eq!(split_secret("key\ntoken=="), ("key", Some("token==")));
    assert_eq!(split_secret("key\n"), ("key", None));
}

// The new name is in a crate this one does not depend on.
#[allow(deprecated)]
#[tokio::test]
async fn profiles_are_read_as_the_cli_reads_them() {
    use aws_config::profile::profile_file::{ProfileFileKind, ProfileFiles};
    let files = ProfileFiles::builder()
        .with_contents(
            ProfileFileKind::Config,
            "[profile sso]\nsso_start_url = https://x.awsapps.com/start\nsso_region = eu-west-1\n\
             sso_account_id = 123456789012\nsso_role_name = dev\nregion = eu-west-1\n",
        )
        .with_contents(
            ProfileFileKind::Credentials,
            "[plain]\naws_access_key_id = AKIA\naws_secret_access_key = s\n",
        )
        .build();
    let of = |name: &'static str| {
        let provider = ProfileFileCredentialsProvider::builder()
            .profile_files(files.clone())
            .profile_name(name)
            .build();
        async move {
            provider
                .provide_credentials()
                .await
                .map_err(|e| no_credentials(name, &error::chain(&e)).to_string())
        }
    };
    assert_eq!(of("plain").await.unwrap().access_key_id(), "AKIA");
    let missing = of("nope").await.unwrap_err();
    assert!(missing.contains("There is no profile nope"), "{missing}");
    // Nobody has signed in to this one here, which is what an expired session is.
    let sso = of("sso").await.unwrap_err();
    assert!(sso.contains("aws sso login --profile sso"), "{sso}");
}

#[test]
fn params_round_trip_and_hold_no_secret() {
    let json = serde_json::json!({
        "engine": "s3", "region": "eu-west-1", "auth": { "mode": "profile", "profile": "work" },
    });
    let p: ConnectionParams = serde_json::from_value(json.clone()).unwrap();
    assert_eq!(serde_json::to_value(&p).unwrap(), json);
    assert!(!p.uses_password());
    let keys = params(DynamoAuth::Keys {
        access_key_id: "AKIA".into(),
    });
    assert!(keys.uses_password());
}
