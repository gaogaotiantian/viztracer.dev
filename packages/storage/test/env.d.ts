declare global {
  namespace Cloudflare {
    interface Env {
      TRACE_BUCKET: R2Bucket;
    }
  }
}

export {};
