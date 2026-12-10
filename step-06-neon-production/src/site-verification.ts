// Google Search Console ownership check for this Worker's workers.dev hostname
// (a URL-prefix property, HTML file method). Google fetches this exact path and
// expects this exact text, which is public by design: it proves who controls the
// site, it grants no access. The text is a copy of google9e254827f1db6f67.html in
// the step folder; test/site-verification.test.ts checks the two stay identical.
export const SITE_VERIFICATION_PATH = "/google9e254827f1db6f67.html";
export const SITE_VERIFICATION_BODY = "google-site-verification: google9e254827f1db6f67.html";

export function siteVerification(): Response {
  return new Response(SITE_VERIFICATION_BODY, {
    status: 200,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
