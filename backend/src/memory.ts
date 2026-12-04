import { pool } from './db.ts';
import { embed } from './embed.ts';

export const addMemory = async (userId: string, content: string, embedding: string) => {
  await pool.query(
      'INSERT INTO memories (user_id, content, embedding) VALUES ($1, $2, $3)',
      [userId, content, embedding]
  )
}

export const findMemory = async (userId: string, embedding: string) => {
  // id là bigint: pg trả về dạng chuỗi (xem bước 4).
  const { rows } = await pool.query<{ id: string; content: string; similarity: number }>(
      `SELECT id, content, 1 - (embedding <=> $2) AS similarity
       FROM memories WHERE user_id = $1 
       ORDER BY embedding <=> $2 LIMIT 8
      `,
      [userId, embedding]
  )
  return rows;
}

// Ký ức liên quan tới câu hỏi: embed câu hỏi (query) rồi lấy tối đa 8 ký ức gần nhất.
// Không lọc theo ngưỡng similarity: đo ở 5a thấy câu không liên quan vẫn có thể cao hơn câu đúng ý,
// nên cứ đưa top 8 và để Claude tự bỏ qua ký ức không liên quan.
export const findRelevantMemories = async (userId: string, question: string): Promise<string[]> => {
  const [vector] = await embed([question], 'query');
  const rows = await findMemory(userId, JSON.stringify(vector));
  return rows.map(row => row.content);
}

// Hai ký ức giống nhau từ mức này trở lên thì coi là cùng một điều: ghi đè bản cũ.
// Đo thật: "mèo Dừa sinh 2023" với "bé Dừa sinh 2022" ≈ 0,915.
const DUPLICATE_THRESHOLD = 0.88;

export const saveFacts = async (userId: string, facts: string[], embeddingFacts: number[][]) => {
  // Chạy lần lượt, không song song: nếu hai sự thật trong cùng một lượt trùng nhau,
  // sự thật sau phải thấy được sự thật trước vừa lưu.
  for (const [i, content] of facts.entries()) {
    const embedding = JSON.stringify(embeddingFacts[i]);
    const [closest] = await findMemory(userId, embedding);

    if (closest && closest.similarity >= DUPLICATE_THRESHOLD) {
      await pool.query(
        'UPDATE memories SET content = $2, embedding = $3, updated_at = now() WHERE id = $1',
        [closest.id, content, embedding]
      );
    } else {
      await addMemory(userId, content, embedding);
    }
  }
}

// ---- Cho màn hình "Ký ức của Gừng" trong app ----

// App khai báo id là number. Cột id là bigint nên pg trả chuỗi; đổi sang number ở đây
// (an toàn tới 2^53, thừa sức cho số ký ức).
export const listMemories = async (userId: string) => {
  const { rows } = await pool.query<{ id: string; content: string; updated_at: Date }>(
    'SELECT id, content, updated_at FROM memories WHERE user_id = $1 ORDER BY updated_at DESC',
    [userId]
  );
  return rows.map(row => ({ ...row, id: Number(row.id) }));
}

// Lọc theo cả user_id: ký ức của người khác thì coi như không có. Trả về có xoá được dòng nào không.
export const deleteMemory = async (userId: string, id: number) => {
  const { rowCount } = await pool.query('DELETE FROM memories WHERE id = $1 AND user_id = $2', [id, userId]);
  return rowCount === 1;
}

export const deleteAllMemories = async (userId: string) => {
  await pool.query('DELETE FROM memories WHERE user_id = $1', [userId]);
}
