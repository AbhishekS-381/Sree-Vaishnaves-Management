import type { NextConfig } from "next";

let s3PublicHostname: string | null = null;
if (process.env.S3_PUBLIC_URL) {
  try {
    s3PublicHostname = new URL(process.env.S3_PUBLIC_URL).hostname;
  } catch {
    s3PublicHostname = null;
  }
}

const remotePatterns: NonNullable<NextConfig["images"]>["remotePatterns"] = [
  { protocol: "https", hostname: "*.up.railway.app" },
  ...(s3PublicHostname && !s3PublicHostname.endsWith(".up.railway.app")
    ? [{ protocol: "https" as const, hostname: s3PublicHostname }]
    : []),
];

const storageOrigins = [
  "https://*.up.railway.app",
  ...(s3PublicHostname && !s3PublicHostname.endsWith(".up.railway.app")
    ? [`https://${s3PublicHostname}`]
    : []),
];

const nextConfig: NextConfig = {
  images: {
    remotePatterns,
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-XSS-Protection', value: '1; mode=block' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          {
            key: 'Cache-Control',
            value: 'no-store, no-cache, must-revalidate, proxy-revalidate',
          },
          {
            key: 'Content-Security-Policy',
            value: [
              "default-src 'self'",
              "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://maps.googleapis.com https://www.youtube.com https://youtube.com https://www.youtube-nocookie.com https://s.ytimg.com https://cdn.plyr.io",
              "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.plyr.io",
              "font-src 'self' https://fonts.gstatic.com",
              `img-src 'self' data: blob: ${storageOrigins.join(' ')} https://firebasestorage.googleapis.com https://i.ytimg.com https://img.youtube.com https://maps.googleapis.com https://maps.gstatic.com`,
              `connect-src 'self' ${storageOrigins.join(' ')} https://www.youtube.com https://youtube.com https://www.youtube-nocookie.com`,
              "frame-src 'self' https://www.google.com https://www.youtube.com https://www.youtube-nocookie.com",
              "frame-ancestors 'none'",
              "base-uri 'self'",
              "form-action 'self'",
            ].join('; '),
          },
        ],
      },
    ];
  },
};

export default nextConfig;
