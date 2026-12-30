//! S3's regions. A bucket lives in one, and every request about it has to go
//! there. Which one is found once per bucket, and there is one client per region.

use std::collections::HashMap;
use std::sync::Mutex;

use aws_sdk_s3::config::Region;
use aws_sdk_s3::Client;

use super::S3Connection;

/// Clients by region, made from one configuration when they are first needed.
pub(in crate::engines) struct Regional {
    base: aws_sdk_s3::Config,
    clients: Mutex<HashMap<String, Client>>,
    /// Bucket → region.
    regions: Mutex<HashMap<String, String>>,
}

impl Regional {
    pub fn new(base: aws_sdk_s3::Config) -> Self {
        Self {
            base,
            clients: Mutex::default(),
            regions: Mutex::default(),
        }
    }

    pub fn client(&self, region: &str) -> Client {
        self.clients
            .lock()
            .unwrap()
            .entry(region.to_string())
            .or_insert_with(|| {
                let config = self
                    .base
                    .to_builder()
                    .region(Region::new(region.to_string()));
                Client::from_conf(config.build())
            })
            .clone()
    }

    pub(super) fn learn(&self, bucket: &str, region: &str) {
        self.regions
            .lock()
            .unwrap()
            .insert(bucket.to_string(), region.to_string());
    }
}

impl S3Connection {
    /// The client to ask about a bucket.
    pub(super) async fn at(&self, bucket: &str) -> Client {
        match &self.regional {
            Some(r) => r.client(&self.region_of(bucket).await),
            None => self.client.clone(),
        }
    }

    /// The region a bucket is in; the home region while that cannot be told.
    pub(super) async fn region_of(&self, bucket: &str) -> String {
        let Some(regional) = &self.regional else {
            return self.region.clone();
        };
        let known = regional.regions.lock().unwrap().get(bucket).cloned();
        if let Some(region) = known {
            return region;
        }
        // S3 names the region in a header, also when it refuses the request or
        // answers that the bucket is elsewhere.
        let found = match self.client.head_bucket().bucket(bucket).send().await {
            Ok(out) => out.bucket_region().map(str::to_string),
            Err(e) => e
                .raw_response()
                .and_then(|r| r.headers().get("x-amz-bucket-region"))
                .map(str::to_string),
        };
        match found {
            Some(region) => {
                regional.learn(bucket, &region);
                region
            }
            None => self.region.clone(),
        }
    }
}
