import type { ResearchSource, ResearchSubject } from './types';

export interface EnrichmentProvider {
  enrich(subject: ResearchSubject): Promise<{ firmographics: Record<string, string | number | null>; source: ResearchSource } | null>;
}

/** Placeholder until Apollo is integrated; never constructed without APOLLO_API_KEY. */
export class ApolloStubProvider implements EnrichmentProvider {
  async enrich(): Promise<never> {
    throw new Error('not implemented');
  }
}

export function apolloProvider(): EnrichmentProvider | null {
  return process.env.APOLLO_API_KEY?.trim() ? new ApolloStubProvider() : null;
}
