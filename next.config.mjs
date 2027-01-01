const DESIGNER_ORIGIN =
  process.env.DESIGNER_ORIGIN || "https://designer-255561670915.us-central1.run.app";

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // The floating dev-tools badge sits top-right where the stats bar's
  // notification bell lives — hide it so it can't swallow clicks in dev.
  devIndicators: false,
  // Graphic Designer 2.0 is a service of its own. Under this console's address
  // it shares the sign-in, and nobody sees a second product. This is a plain
  // pass-through, not a function, so a photo is not held to the relay's 4.5 MB.
  rewrites: async () => [
    { source: "/designer/:path*", destination: `${DESIGNER_ORIGIN}/designer/:path*` },
  ],
  // Preview/demo mode (mock all-roles user, canned GET fixtures from
  // lib/demo.ts) is OFF unless the build explicitly sets
  // NEXT_PUBLIC_PREVIEW_NO_AUTH=1. This repo is now the live console, so
  // no deployment may boot into fixtures by omission — a visitor must see
  // the real sign-in and the real backend. Set the variable to "1" only on
  // a throwaway UI-lab preview; lib/api.timeout.test.ts pins this default.
};

export default nextConfig;
