import { gunzip, gzip, utf8 } from "@vt/test-fixtures";

export const fileOf = (data: string | Uint8Array<ArrayBuffer>, name = "trace.json"): File =>
  new File([typeof data === "string" ? utf8(data) : data], name);

export const gzFileOf = async (text: string): Promise<File> => fileOf(await gzip(text), "trace.json.gz");

export async function gunzipBlob(blob: Blob): Promise<string> {
  return new TextDecoder().decode(await gunzip(new Uint8Array(await blob.arrayBuffer())));
}

export async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? `no-code:${String(e)}`;
  }
  return "no-error";
}
