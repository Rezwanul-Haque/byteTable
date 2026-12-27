//! Rules with no I/O.

use serde::{Deserialize, Serialize};

pub const MB: u64 = 1024 * 1024;
/// Files larger than this upload in parts of this size.
pub const PART: u64 = 16 * MB;
/// S3 takes at most this many parts per upload.
const MAX_PARTS: u64 = 10_000;
/// A text preview reads at most this much.
pub const PREVIEW: u64 = 256 * 1024;

/// The seven colour groups the Map and the breakdowns use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Group {
    Image,
    Video,
    Data,
    Text,
    Doc,
    Archive,
    Other,
}

fn extension(key: &str) -> String {
    let leaf = key.rsplit('/').next().unwrap_or(key);
    match leaf.rsplit_once('.') {
        Some((_, ext)) => ext.to_ascii_lowercase(),
        None => String::new(),
    }
}

/// The group of a key, from its extension: a listing gives no content type.
/// Mirrors `groupOf` in `src/features/browse/minio/objects.ts`.
pub fn group_of(key: &str) -> Group {
    match extension(key).as_str() {
        "jpg" | "jpeg" | "png" | "gif" | "webp" | "avif" | "svg" | "ico" | "bmp" | "tif"
        | "tiff" | "heic" => Group::Image,
        "mp4" | "m4v" | "mov" | "webm" | "mkv" | "avi" => Group::Video,
        "json" | "jsonl" | "ndjson" | "csv" | "tsv" | "parquet" => Group::Data,
        "pdf" => Group::Doc,
        "gz" | "zip" | "tar" | "tgz" | "bz2" | "zst" | "xz" | "7z" | "rdb" => Group::Archive,
        "txt" | "log" | "md" | "sql" | "yaml" | "yml" | "xml" | "html" => Group::Text,
        _ => Group::Other,
    }
}

/// The content type an upload is stored with.
pub fn content_type(key: &str) -> &'static str {
    match extension(key).as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "bmp" => "image/bmp",
        "tif" | "tiff" => "image/tiff",
        "heic" => "image/heic",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "txt" | "log" => "text/plain",
        "md" => "text/markdown",
        "html" => "text/html",
        "css" => "text/css",
        "js" => "text/javascript",
        "csv" => "text/csv",
        "tsv" => "text/tab-separated-values",
        "json" => "application/json",
        "jsonl" | "ndjson" => "application/x-ndjson",
        "parquet" => "application/vnd.apache.parquet",
        "pdf" => "application/pdf",
        "xml" => "application/xml",
        "yaml" | "yml" => "application/yaml",
        "sql" => "application/sql",
        "gz" | "tgz" => "application/gzip",
        "zip" => "application/zip",
        "tar" => "application/x-tar",
        _ => "application/octet-stream",
    }
}

/// 16 MB, or more when the file would otherwise need over 10,000 parts.
pub fn part_size(size: u64) -> u64 {
    let least = size.div_ceil(MAX_PARTS);
    PART.max(least.div_ceil(MB) * MB)
}

pub fn part_count(size: u64) -> u32 {
    if size <= PART {
        1
    } else {
        size.div_ceil(part_size(size)) as u32
    }
}

pub fn leaf(key: &str) -> &str {
    key.trim_end_matches('/').rsplit('/').next().unwrap_or(key)
}

/// The name an object is saved under. A key may hold anything, so characters
/// that mean something to a file system are replaced: a key can never choose
/// the folder it is written to.
pub fn local_name(key: &str) -> String {
    let name: String = leaf(key)
        .chars()
        .map(|c| match c {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let name = name.trim_end_matches(['.', ' ']);
    if name.is_empty() {
        "_".to_string()
    } else {
        name.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_never_needs_more_parts_than_s3_takes() {
        assert_eq!(part_count(PART), 1);
        assert_eq!(part_count(PART + 1), 2);
        assert_eq!(part_count(240 * MB), 15);
        let huge = 5 * 1024 * 1024 * MB;
        assert!(u64::from(part_count(huge)) <= MAX_PARTS);
        assert_eq!(part_size(huge) % MB, 0);
    }

    #[test]
    fn a_key_cannot_choose_where_it_is_saved() {
        assert_eq!(local_name("a/b/report.pdf"), "report.pdf");
        assert_eq!(local_name("a/.."), "_");
        assert_eq!(local_name("a/..\\..\\evil.exe"), ".._.._evil.exe");
        assert_eq!(local_name("C:evil"), "C_evil");
    }

    #[test]
    fn groups_come_from_the_extension_of_the_last_segment() {
        assert_eq!(group_of("a.png/readme"), Group::Other);
        assert_eq!(group_of("x/api.jsonl.gz"), Group::Archive);
        assert_eq!(group_of("x/ORDERS.CSV"), Group::Data);
    }
}
