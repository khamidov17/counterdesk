import { anthropicProvider, claudeCliProvider, demoProvider, openAIProvider } from './agent-providers.ts';
import type { Provider } from './agent-types.ts';

export const PROVIDERS = ['demo', 'openai', 'anthropic', 'claude-cli'] as const;

/** Chooses the model provider from AGENT_PROVIDER and the matching API key and model variables. */
export function providerFromEnv(env: Record<string, string | undefined>): Provider {
  const mode = env.AGENT_PROVIDER ?? 'demo';
  const rate = (value: string | undefined) => (value === undefined ? undefined : Number(value));
  const rates = {
    inputUsdPerMillion: rate(env.INPUT_USD_PER_MILLION),
    outputUsdPerMillion: rate(env.OUTPUT_USD_PER_MILLION),
  };
  switch (mode) {
    case 'demo':
      return demoProvider;
    case 'openai':
      return openAIProvider({ apiKey: env.OPENAI_API_KEY ?? '', model: env.OPENAI_MODEL, ...rates });
    case 'anthropic':
      return anthropicProvider({ apiKey: env.ANTHROPIC_API_KEY ?? '', model: env.ANTHROPIC_MODEL, ...rates });
    case 'claude-cli':
      return claudeCliProvider({ model: env.CLAUDE_CLI_MODEL });
    default:
      throw new Error('AGENT_PROVIDER must be one of ' + PROVIDERS.join(', '));
  }
}
