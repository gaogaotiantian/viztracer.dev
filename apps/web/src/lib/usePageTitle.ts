import { useEffect } from "react";

/** Same as `<title>` in index.html, which pages without their own title keep. */
const SITE_TITLE = "viztracer.dev - view & share VizTracer traces";

/** Browser-tab title while the calling component is mounted. */
export function usePageTitle(title: string | undefined) {
  useEffect(() => {
    if (!title) return;
    document.title = `${title} - viztracer.dev`;
    return () => {
      document.title = SITE_TITLE;
    };
  }, [title]);
}
