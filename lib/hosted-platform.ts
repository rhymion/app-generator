// Which hosting platform the process runs on: one answer for every check that is stricter there (no
// attachment on an ephemeral disk, no plain database or Redis connection).
//
// A platform is recognized by a variable it sets itself. DEPLOY_PLATFORM states it explicitly and wins; the
// deployment sets it where the platform gives no reliable sign of its own (for example ECS on EC2 behind a
// custom agent). Local development, `next start` against Docker databases and CI set none of these.

export type HostedPlatform = 'vercel' | 'gcp' | 'aws' | 'azure';

type Env = Record<string, string | undefined>;

const PLATFORMS: readonly HostedPlatform[] = ['vercel', 'gcp', 'aws', 'azure'];

/** Variables set by the platform itself, never by this repository. */
const PLATFORM_VARIABLES: readonly [variable: string, platform: HostedPlatform][] = [
  ['VERCEL', 'vercel'],
  ['K_SERVICE', 'gcp'], // Cloud Run service
  ['ECS_CONTAINER_METADATA_URI_V4', 'aws'], // ECS task, Fargate included
  ['CONTAINER_APP_NAME', 'azure'], // Container Apps
  ['CONTAINER_APP_JOB_NAME', 'azure'], // Container Apps job
];

/** The platform, or null outside a hosted deployment. An unknown DEPLOY_PLATFORM throws: ignoring it would drop the checks. */
export function hostedPlatform(env: Env = process.env): HostedPlatform | null {
  const explicit = env.DEPLOY_PLATFORM;
  if (explicit) {
    const known = PLATFORMS.find((p) => p === explicit);
    if (!known) throw new Error(`DEPLOY_PLATFORM must be one of ${PLATFORMS.join(', ')}, got: ${explicit}`);
    return known;
  }
  return PLATFORM_VARIABLES.find(([variable]) => env[variable])?.[1] ?? null;
}
