//! A request body that reads a slice of a file and counts what it has read, so
//! a 16 MB part shows progress before it is finished. Nothing is buffered beyond
//! one chunk, whatever the part size.

use std::io::{Read, Seek, SeekFrom};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};

use aws_sdk_s3::primitives::{ByteStream, SdkBody};
use base64::Engine;
use bytes::Bytes;
use http_body::{Body, Frame, SizeHint};
use md5::{Digest, Md5};
use tokio::io::{AsyncRead, AsyncSeek, ReadBuf};

use crate::shared::error::AppError;
use crate::shared::object_store::FileSlice;

const CHUNK: usize = 64 * 1024;
/// The checksum of nothing.
pub(super) const EMPTY_MD5: &str = "1B2M2Y8AsgTpgAmY7PhCfg==";

/// The slice's MD5 as `Content-MD5` takes it. It is read once more for this.
pub(super) async fn md5(slice: &FileSlice) -> Result<String, AppError> {
    let slice = slice.clone();
    let read = move || -> std::io::Result<String> {
        let mut file = std::fs::File::open(&slice.path)?;
        file.seek(SeekFrom::Start(slice.offset))?;
        let mut hash = Md5::new();
        std::io::copy(&mut file.take(slice.len), &mut hash)?;
        Ok(base64::engine::general_purpose::STANDARD.encode(hash.finalize()))
    };
    tokio::task::spawn_blocking(read)
        .await
        .map_err(|_| AppError::Io("the file could not be read".into()))?
        .map_err(|e| AppError::Io(format!("the file could not be read ({e})")))
}

struct FileBody {
    file: std::io::Result<tokio::fs::File>,
    seek: Option<u64>,
    left: u64,
    sent: Arc<AtomicU64>,
}

impl FileBody {
    fn open(slice: &FileSlice) -> Self {
        // A retried attempt starts over, so its count does too.
        slice.sent.store(0, Ordering::Relaxed);
        Self {
            file: std::fs::File::open(&slice.path).map(tokio::fs::File::from_std),
            seek: Some(slice.offset),
            left: slice.len,
            sent: Arc::clone(&slice.sent),
        }
    }
}

impl Body for FileBody {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, std::io::Error>>> {
        let me = self.get_mut();
        if me.left == 0 {
            return Poll::Ready(None);
        }
        let file = match &mut me.file {
            Ok(f) => f,
            Err(e) => {
                let e = std::io::Error::new(e.kind(), e.to_string());
                me.left = 0;
                return Poll::Ready(Some(Err(e)));
            }
        };
        if let Some(at) = me.seek {
            if let Err(e) = Pin::new(&mut *file).start_seek(SeekFrom::Start(at)) {
                return Poll::Ready(Some(Err(e)));
            }
            me.seek = None;
        }
        if let Err(e) = std::task::ready!(Pin::new(&mut *file).poll_complete(cx)) {
            return Poll::Ready(Some(Err(e)));
        }
        let mut buf = vec![0u8; CHUNK.min(me.left as usize)];
        let mut read = ReadBuf::new(&mut buf);
        if let Err(e) = std::task::ready!(Pin::new(file).poll_read(cx, &mut read)) {
            return Poll::Ready(Some(Err(e)));
        }
        let n = read.filled().len();
        if n == 0 {
            me.left = 0;
            return Poll::Ready(Some(Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "the file became shorter while it was being uploaded",
            ))));
        }
        buf.truncate(n);
        me.left -= n as u64;
        me.sent.fetch_add(n as u64, Ordering::Relaxed);
        Poll::Ready(Some(Ok(Frame::data(Bytes::from(buf)))))
    }

    fn is_end_stream(&self) -> bool {
        self.left == 0
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.left)
    }
}

pub(super) fn stream(slice: &FileSlice) -> ByteStream {
    let slice = slice.clone();
    ByteStream::new(SdkBody::retryable(move || {
        SdkBody::from_body_1_x(FileBody::open(&slice))
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn reads_only_its_slice_counts_it_and_can_start_over() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("f");
        let data: Vec<u8> = (0..200_000u32).map(|i| i as u8).collect();
        std::fs::write(&path, &data).unwrap();
        let slice = FileSlice {
            path,
            offset: 1000,
            len: 150_000,
            sent: Arc::default(),
        };
        for _ in 0..2 {
            let got = stream(&slice).collect().await.unwrap().into_bytes();
            assert_eq!(&got[..], &data[1000..151_000]);
            assert_eq!(slice.sent.load(Ordering::Relaxed), 150_000);
        }
    }

    #[tokio::test]
    async fn a_file_that_shrank_is_an_error_not_a_short_upload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("f");
        std::fs::write(&path, b"short").unwrap();
        let slice = FileSlice {
            path,
            offset: 0,
            len: 50,
            sent: Arc::default(),
        };
        assert!(stream(&slice).collect().await.is_err());
    }
}
