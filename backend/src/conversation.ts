import type Anthropic from '@anthropic-ai/sdk';

const conversation = new Map<string, Anthropic.MessageParam[]>();

export const addMessage = (id: string, message: Anthropic.MessageParam) => {
  const previousMessages = getMessages(id);
  conversation.set(id, [...previousMessages, message]);
}

export const getMessages = (id: string) => {
  return conversation.get(id) || [];
}