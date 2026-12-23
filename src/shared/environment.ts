export type Environment = 'local' | 'staging' | 'production' | 'unknown';

/**
 * Maps an APP_ENV value to an environment. Anything that looks like production
 * ("production-eu", "prd", "prod-1") counts as production: a wrong guess here
 * must cost a prompt, never a missing one. The run guard and every surface
 * that turns red use this same function.
 */
export function normalizeEnvironment(value: string | undefined): Environment {
    const lower = (value ?? '').trim().toLowerCase();
    if (lower.includes('prod') || /(^|[^a-z])(prd|live)([^a-z]|$)/.test(lower)) return 'production';
    if (/^(staging|stage|stg|uat)([^a-z]|$)/.test(lower)) return 'staging';
    if (/^(local|dev|development|testing|test)([^a-z]|$)/.test(lower)) return 'local';
    return 'unknown';
}
