import type { NextConfig } from "next";
import { assertRequiredEnv } from "./src/lib/required-env";

assertRequiredEnv();

const nextConfig: NextConfig = {
  /* config options here */
};

export default nextConfig;
