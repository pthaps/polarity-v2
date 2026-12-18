/** @type {import('next').NextConfig} */

// Baseline security headers for every route. A Content-Security-Policy is intentionally left out for now:
// Next.js injects inline scripts, so a CSP needs nonces and should be added and tested on its own.
const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
];

const nextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
  experimental: {
    // Vercel などの serverless で API が CSV を読むとき、ファイルトレースに含める
    outputFileTracingIncludes: {
      "/api/analyze": ["./src/data/ad-fontes-media.csv"],
      "/api/extension-analyze": ["./src/data/ad-fontes-media.csv"],
    },
    // undici is loaded at runtime by the article fetcher (SSRF-safe agent); don't bundle it
    serverComponentsExternalPackages: ["undici"],
  },
  // macOS で EMFILE (too many open files) になると dev が / を 404 にすることがあるため、
  // ネイティブ watch の代わりにポーリングで監視する（開発時のみ）。
  webpack: (config, { dev }) => {
    if (dev) {
      config.watchOptions = {
        poll: 2000,
        aggregateTimeout: 300,
      };
    }
    return config;
  },
};

export default nextConfig;
