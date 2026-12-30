import { describe, expect, it } from 'vitest';
import { hostedPlatform } from './hosted-platform';

describe('hostedPlatform', () => {
  it.each([
    ['VERCEL', 'vercel'],
    ['K_SERVICE', 'gcp'],
    ['ECS_CONTAINER_METADATA_URI_V4', 'aws'],
    ['CONTAINER_APP_NAME', 'azure'],
    ['CONTAINER_APP_JOB_NAME', 'azure'],
  ])('recognizes %s as %s', (variable, platform) => {
    expect(hostedPlatform({ [variable]: 'x' })).toBe(platform);
  });

  it('is null outside a hosted deployment, whatever NODE_ENV is', () => {
    expect(hostedPlatform({})).toBeNull();
    expect(hostedPlatform({ NODE_ENV: 'production', DEPLOY_PLATFORM: '', K_SERVICE: '' })).toBeNull();
  });

  it('lets DEPLOY_PLATFORM decide, and refuses a value it does not know', () => {
    expect(hostedPlatform({ DEPLOY_PLATFORM: 'aws' })).toBe('aws');
    expect(hostedPlatform({ DEPLOY_PLATFORM: 'azure', K_SERVICE: 'svc' })).toBe('azure');
    expect(() => hostedPlatform({ DEPLOY_PLATFORM: 'amazon' })).toThrow(/DEPLOY_PLATFORM must be one of/);
  });
});
