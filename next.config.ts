import type { NextConfig } from "next";
import { assertRequiredEnv } from "./src/lib/required-env";
import { SERVER_ACTION_BODY_LIMIT_BYTES } from "./src/lib/storage/upload-limits";

assertRequiredEnv();

const nextConfig: NextConfig = {
  experimental: {
    serverActions: { bodySizeLimit: SERVER_ACTION_BODY_LIMIT_BYTES },
  },
};

export default nextConfig;
