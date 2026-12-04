import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';

const client = new Anthropic();

import { GLOBAL_SYSTEM, EXTRACT_FACTS_SYSTEM } from './persona.ts';

export const createChatStream = (messages: Anthropic.MessageParam[]) => {
  return client.messages.stream({
    model: 'claude-haiku-5-5',
    max_tokens: 4096,
    thinking: { type: 'disabled' },
    system: GLOBAL_SYSTEM,
    messages: messages
  });
}

// Ngày theo giờ Việt Nam, dạng YYYY-MM-DD. toISOString() tính theo UTC nên từ 0h tới 7h sáng
// vẫn ra ngày hôm qua. Locale sv-SE (Thuỵ Điển) có sẵn định dạng YYYY-MM-DD.
const todayInVietnam = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Ho_Chi_Minh' });

export const extractFacts = async (userMessage: string, assistantReply: string) : Promise<string[]> => {
  const res = await client.messages.parse({
    model: 'claude-haiku-5-5',
    max_tokens: 1024,
    thinking: { type: 'disabled' },
    system: EXTRACT_FACTS_SYSTEM,
    messages: [
      { role: 'user', content: `<ngày>${todayInVietnam()}</ngày>\n<người_dùng>${userMessage}</người_dùng>\n<gừng>${assistantReply}</gừng>` },
    ],
    output_config: { format: zodOutputFormat(
      z.object({ facts: z.array(z.string()) })) 
    },
  })

  return res.parsed_output?.facts.filter(f => f.trim()) || [];
}
