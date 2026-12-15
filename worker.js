/**
 * Worker entry: serves the Astro static assets, with Markdown content
 * negotiation (acceptmarkdown.com) on the homepage and missing pages.
 *
 * The site deploys to Cloudflare as static assets. Without a Worker, a
 * request with `Accept: text/markdown` receives HTML with no `Vary: Accept`,
 * so agents cannot discover a Markdown representation and shared caches
 * cannot keep the variants apart. This Worker answers Markdown requests for
 * `/` with the site's llms.txt as its Markdown mirror and adds `Vary: Accept`
 * to HTML responses.
 *
 * Astro builds both Markdown documents (src/pages/llms.txt.js and
 * src/pages/404.md.js); this Worker only negotiates which one to serve.
 *
 * Hashed build files under /_astro/ skip the Worker (see run_worker_first in
 * wrangler.json), so images and fonts go straight from the asset cache with
 * the long-lived headers in public/_headers.
 */

const markdownContentType = "text/markdown; charset=utf-8";

function parseAcceptHeader(header) {
  return header
    .split(",")
    .map((part) => {
      const [type, ...params] = part.split(";");
      let q = 1;

      for (const param of params) {
        const match = param.trim().match(/^q=\s*([0-9]*\.?[0-9]+)$/i);
        if (match) {
          q = Number.parseFloat(match[1]);
        }
      }

      return { type: type.trim().toLowerCase(), q };
    })
    .filter((entry) => entry.type !== "");
}

function qualityFor(entries, type) {
  const entry = entries.find((candidate) => candidate.type === type);
  return entry?.q;
}

/**
 * True when the client explicitly accepts Markdown and does not clearly
 * prefer HTML. Plain browser Accept headers never mention Markdown, so
 * browser traffic is unaffected. The most specific matching range wins.
 */
function prefersMarkdown(acceptHeader) {
  if (!acceptHeader) {
    return false;
  }

  const entries = parseAcceptHeader(acceptHeader);
  const markdownQ = qualityFor(entries, "text/markdown") ?? 0;

  if (markdownQ <= 0) {
    return false;
  }

  return markdownQ >= htmlQuality(entries);
}

/** Best-match quality value for HTML across the usual media ranges. */
function htmlQuality(entries) {
  return (
    qualityFor(entries, "text/html") ??
    qualityFor(entries, "text/*") ??
    qualityFor(entries, "*/*") ??
    0
  );
}

/** Adds Accept to a Vary header value without duplicating entries. */
function addAcceptToVary(vary) {
  const values = (vary ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const normalized = new Set(values.map((value) => value.toLowerCase()));

  if (!normalized.has("*") && !normalized.has("accept")) {
    values.push("Accept");
  }

  return values.join(", ");
}

const passthroughAssetHeaders = [
  "Cache-Control",
  "Content-Length",
  "ETag",
  "Last-Modified",
];

/**
 * Answers a Markdown request for the homepage with the llms.txt site map,
 * keeping the source asset's caching metadata so HEAD requests and
 * revalidation behave like any other asset.
 */
async function markdownHomepageResponse(request, env) {
  const source = await env.ASSETS.fetch(
    new Request(new URL("/llms.txt", request.url), request),
  );

  if (!source.ok && source.status !== 304) {
    return null;
  }

  const headers = new Headers();

  for (const name of passthroughAssetHeaders) {
    const value = source.headers.get(name);

    if (value) {
      headers.set(name, value);
    }
  }

  headers.set("Content-Type", markdownContentType);
  headers.set("Vary", "Accept");

  return new Response(
    request.method === "HEAD" || source.status === 304 ? null : source.body,
    {
      status: source.status,
      headers,
    },
  );
}

/**
 * Replaces an HTML 404 with the Markdown 404 page Astro builds at /404.md,
 * without carrying over the HTML representation's metadata.
 */
async function markdownNotFoundResponse(request, response, env) {
  // A plain GET, so the original request's validators and ranges never apply.
  const source = await env.ASSETS.fetch(
    new Request(new URL("/404.md", request.url)),
  );

  if (!source.ok) {
    return null;
  }

  const headers = new Headers(response.headers);

  for (const name of [
    "Content-Length", "Content-Encoding", "ETag", "Last-Modified",
    "Content-Range", "Accept-Ranges", "Content-MD5", "Digest",
    "Content-Digest", "Repr-Digest",
  ]) {
    headers.delete(name);
  }

  headers.set("Content-Type", markdownContentType);
  const length = source.headers.get("Content-Length");
  if (length) {
    headers.set("Content-Length", length);
  }
  headers.set("Vary", addAcceptToVary(headers.get("Vary")));

  return new Response(request.method === "HEAD" ? null : source.body, {
    status: 404,
    headers,
  });
}

/** Returns the response with Accept merged into its Vary header. */
function withVaryAccept(response) {
  const headers = new Headers(response.headers);
  headers.set("Vary", addAcceptToVary(headers.get("Vary")));

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request, env) {
    const acceptsMarkdown =
      (request.method === "GET" || request.method === "HEAD") &&
      prefersMarkdown(request.headers.get("Accept"));

    const pathname = new URL(request.url).pathname;

    // The old Hugo site's feed; Google still crawls it.
    if (pathname === "/index.xml") {
      return Response.redirect(new URL("/blog/rss.xml", request.url), 301);
    }

    if (
      acceptsMarkdown &&
      (pathname === "/" || pathname === "/index.html")
    ) {
      // The homepage is a designed landing page without a Markdown body, so
      // agents get the llms.txt site map as its Markdown mirror.
      const markdown = await markdownHomepageResponse(request, env);

      if (markdown) {
        return markdown;
      }
    }

    const response = await env.ASSETS.fetch(request);
    const contentType = (response.headers.get("Content-Type") ?? "")
      .split(";")[0].trim().toLowerCase();

    if (acceptsMarkdown && response.status === 404 && contentType === "text/html") {
      const markdown = await markdownNotFoundResponse(request, response, env);

      if (markdown) {
        return markdown;
      }
    }

    return contentType === "text/html"
      ? withVaryAccept(response)
      : response;
  },
};
