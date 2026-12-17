import { describe, expect, it } from "vitest";
import { renderStudioDocumentToHtml } from "../index";

describe("studio-renderer Bidi and code block directionality", () => {
  it("preserves explicit rtl direction on paragraphs and renders code blocks with dir=\"ltr\"", () => {
    const html = renderStudioDocumentToHtml({
      root: {
        type: "root",
        direction: null,
        format: "",
        indent: 0,
        version: 1,
        children: [
          {
            type: "paragraph",
            direction: "rtl",
            format: "",
            indent: 0,
            version: 1,
            children: [
              {
                type: "text",
                text: "مرحبا Mixed LTR text",
                format: 0,
                detail: 0,
                mode: "normal",
                style: "",
                version: 1,
              },
            ],
          },
          {
            type: "code",
            language: "ts",
            direction: null,
            format: "",
            indent: 0,
            version: 1,
            children: [
              {
                type: "text",
                text: "const x = 1;",
                format: 0,
                detail: 0,
                mode: "normal",
                style: "",
                version: 1,
              },
            ],
          },
        ],
      },
    });

    expect(html).toContain('<p dir="rtl">');
    expect(html).toContain('<pre dir="ltr"><code>const x = 1;</code></pre>');
  });
});
