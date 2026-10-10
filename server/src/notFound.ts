/**
 * Unknown URLs. A browser that asks for a page (GET or HEAD, Accept: text/html) outside the API and machine routes gets the
 * console's "Page not found" page with a link home. Everything else, every /api/... path included, keeps the JSON 404.
 * The page names no path, so nothing the visitor typed is echoed back.
 */
const MACHINE = /^\/(api|mcp|connector|bridge|onboard|relay|health)(\/|$)/;

export function wantsPage(method: string, path: string, accept: string | undefined): boolean {
  return (method === 'GET' || method === 'HEAD') && !MACHINE.test(path) && /\btext\/html\b/.test(accept ?? '');
}

export const NOT_FOUND_PAGE = `<!doctype html>
<html lang="en" data-theme="dark">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark light">
<title>Page not found · Conclave</title>
<link rel="stylesheet" href="/style.css">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
</head>
<body>
<main class="login">
  <section class="nf">
    <img src="/favicon.svg" alt="Conclave">
    <h1 class="login-name">Page not found</h1>
    <p>There is no page at this address on this Conclave hub.</p>
    <a class="btn pri lg" href="/">Go to the Conclave console</a>
  </section>
</main>
</body>
</html>
`;
