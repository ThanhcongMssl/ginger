import { z } from 'zod';

const token = process.env.VOYAGE_API_KEY;
if (!token) throw new Error('Missing VOYAGE_API_KEY env');

export async function embed (texts: string[], type: 'document' | 'query') : Promise<number[][]> {
  const res = await fetch('https://api.voyageai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      input: texts,
      input_type: type,
      model: 'voyage-3.5'
    })
  })

  if (!res.ok) throw new Error(`Lỗi server ${res.status} ${await res.text()}`);
  const { data } = z
    .object({ 
      data: z.array(
        z.object({ 
          embedding: z.array(z.number()) 
        })
      ) 
    })
    .parse(await res.json())
 
  return data.map(d => d.embedding);
}
