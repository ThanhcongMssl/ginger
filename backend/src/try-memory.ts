// Script thử bộ nhớ dài hạn: lưu vài ký ức rồi tìm bằng câu hỏi, in ra độ giống (similarity).
// Chạy: node --env-file=.env src/try-memory.ts
// Tạo một user tạm và xoá ở cuối (ON DELETE CASCADE xoá luôn ký ức của user đó).
import { pool } from './db.ts';
import { embed } from './embed.ts';
import { addMemory, findMemory } from './memory.ts';

const MEMORIES = [
  'Người dùng nuôi một con mèo tên Dừa',
  'Người dùng là lập trình viên front-end',
  'Người dùng thích uống cà phê sữa đá',
  'Người dùng sống ở Hà Nội',
  'Người dùng có một em gái đang học đại học',
];

const QUESTIONS = [
  'Con mèo của anh tên gì?',
  'Anh làm nghề gì?',
  'Anh hay uống gì buổi sáng?',
  'Thời tiết chỗ anh thế nào?',
  'Thủ đô nước Úc là gì?', // không liên quan ký ức nào: similarity nên thấp
];

const { rows } = await pool.query<{ id: string }>('INSERT INTO users DEFAULT VALUES RETURNING id');
const userId = rows[0].id;

try {
  // Embed cả 5 ký ức trong một lần gọi Voyage (rẻ và nhanh hơn gọi 5 lần).
  const vectors = await embed(MEMORIES, 'document');
  for (const [i, content] of MEMORIES.entries()) {
    await addMemory(userId, content, JSON.stringify(vectors[i]));
  }
  console.log(`Đã lưu ${MEMORIES.length} ký ức.\n`);

  const questionVectors = await embed(QUESTIONS, 'query');
  for (const [i, question] of QUESTIONS.entries()) {
    const found = await findMemory(userId, JSON.stringify(questionVectors[i]));
    console.log(`❓ ${question}`);
    for (const { content, similarity } of found.slice(0, 3)) {
      console.log(`   ${similarity.toFixed(3)}  ${content}`);
    }
    console.log();
  }
} finally {
  await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  await pool.end(); // đóng pool, nếu không script không tự thoát
}
