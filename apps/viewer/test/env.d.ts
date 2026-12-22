declare global {
  namespace Cloudflare {
    interface Env {
      TRACE_BUCKET: R2Bucket;
      ANALYTICS: AnalyticsEngineDataset;
    }
  }
}

export {};
