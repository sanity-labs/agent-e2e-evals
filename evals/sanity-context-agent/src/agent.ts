import type { LanguageModel, ModelMessage } from 'ai';

export const BASE_INSTRUCTIONS =
  'You are a customer support agent. Answer concisely and rely only on verified information from your connected knowledge sources.';

export interface SupportTurnInput {
  model: LanguageModel;
  threadId: string;
  messages: ModelMessage[];
}

export interface SupportTurnResult {
  text: string;
}

export async function runSupportTurn(_input: SupportTurnInput): Promise<SupportTurnResult> {
  throw new Error('Not implemented');
}
