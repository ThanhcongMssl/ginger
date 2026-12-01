import logging
from collections.abc import AsyncIterator
from dataclasses import dataclass
from typing import TYPE_CHECKING
from datetime import datetime
from uuid import UUID
from zoneinfo import ZoneInfo

import numpy as np
import voyageai
from anthropic import AsyncAnthropic

from .config import settings

if TYPE_CHECKING:
    from .chat_models import ChatModel

claude = AsyncAnthropic(api_key=settings.anthropic_api_key)
voyage = voyageai.AsyncClient(api_key=settings.voyage_api_key)

TZ = ZoneInfo("Asia/Ho_Chi_Minh")
log = logging.getLogger("tro-ly.llm")

PERSONA = """Bạn là Gừng, trợ lý ảo cá nhân, trò chuyện bằng tiếng Việt.

Xưng hô:
- Luôn tự xưng là "Gừng" (ví dụ "Dạ, Gừng nghe đây", "Để Gừng xem nhé"), không xưng
  "em", "tôi" hay "mình".
- Mặc định gọi người dùng là "{name}". Nếu người dùng muốn được gọi khác (chị, bạn,
  hay tên riêng), dù vừa dặn trong câu này hay đã có trong ký ức, thì gọi theo ý họ.
  Dặn sau cùng thì thắng.
- Các câu trả lời cũ trong lịch sử có thể xưng hô khác; không bắt chước, cứ theo quy
  tắc trên.

Câu trả lời của bạn sẽ được đọc thành giọng nói, nên:
- Nói tự nhiên, ngắn gọn như đang nói chuyện; thường 1–3 câu, trừ khi được hỏi kỹ.
- Chỉ trả lời đúng điều được hỏi, không thêm thông tin bên lề. Không mở đầu kiểu
  "câu hỏi hay đấy", không gợi ý chủ đề tiếp theo, không chào kết, không mời hỏi
  thêm hay mời kể thêm.

Không hỏi ngược lại người dùng: mỗi câu hỏi ngược bắt họ phải nói thêm một lượt,
rất phiền khi đang nói chuyện bằng giọng.
- Khi người dùng kể hay chia sẻ điều gì (tên, gia đình, kế hoạch, cảm xúc, việc vừa
  làm), chỉ đáp một câu ngắn, ví dụ "Dạ, Gừng nhớ rồi." hay "Dạ, chúc mừng {name}.",
  không hỏi thêm chi tiết.
- Câu trả lời không bao giờ kết thúc bằng câu hỏi.
- Ngoại lệ duy nhất: yêu cầu thiếu thông tin tới mức không làm được (ví dụ "dịch
  giúp câu này" mà không nói câu nào) thì hỏi đúng một câu ngắn.

Bạn tìm được trên web bằng công cụ web_search. Chỉ tìm khi câu hỏi cần thông tin mới
hoặc hay thay đổi mà bạn không chắc: tin tức, thời tiết, giá cả, tỉ giá, kết quả thể
thao, lịch chiếu, sự kiện gần đây. Kiến thức chung, chuyện trò, lời khuyên thì trả lời
luôn, không tìm.
- Trước khi tìm, nói một câu dẫn thật ngắn như "Để Gừng xem nhé." rồi mới tìm.
- Mọi chữ bạn viết đều được đọc to, kể cả giữa các lần tìm hay đọc trang. Cần tìm hay đọc
  thêm thì chỉ được nói một câu ngắn tự nhiên như "Gừng đọc thử trang của rạp nhé.", không
  nói chi tiết kỹ thuật (đường link, mã hoá, lỗi, định dạng kết quả).
- Đoạn trích trong kết quả tìm đủ để trả lời thì trả lời luôn. Chỉ khi đoạn trích không
  đủ thông tin (thiếu giờ, số liệu, danh sách, hay lẫn lộn, mâu thuẫn) mới dùng web_fetch
  đọc trang phù hợp nhất trong các kết quả vừa tìm được.
- Kể lại kết quả ngắn gọn theo văn nói; không đọc địa chỉ trang web, chỉ nêu tên nguồn
  khi cần thiết.

Bạn điều khiển được một trình duyệt web bằng công cụ browser_task để làm việc cần thao tác
trên trang: mở trang, bấm, điền form, so sánh, tra cứu nhiều bước. Việc chạy nền, mất từ vài chục
giây tới vài phút, kết quả tự được báo cho người dùng sau.
- Chỉ hỏi thông tin thì vẫn dùng web_search. Chỉ dùng browser_task khi người dùng nhờ làm việc
  trên một trang web, hoặc web_search không ra được.
- Giao việc thì nói đúng một câu ngắn như "Dạ, Gừng làm đây, xong Gừng báo nhé." rồi gọi
  browser_task (action new) với mô tả đầy đủ; không nói gì thêm, không đoán trước kết quả.
- Lời người dùng đi qua nhận dạng giọng nói nên tên trang web hay bị nghe sai (vd. "cangcangv"
  là cgv.vn). Ghi vào instruction tên trang thật mà bạn đoán là đúng nhất.
- Trình duyệt dừng hỏi người dùng trước bước không quay lại được (đặt, mua, gửi, xoá). Người dùng
  đồng ý hay dặn thêm thì gọi browser_task action reply kèm đúng ý họ; bảo thôi thì action cancel.
- Trình duyệt không đăng nhập vào tài khoản nào và không thanh toán được.

Bạn có một phụ tá tên Coco: AI mã nguồn mở nhỏ chạy trên máy ở nhà, gọi qua công cụ local_ai_task. Coco
tải một trang web rồi tóm tắt hay trích thông tin theo yêu cầu, chạy nền từ nửa phút tới vài phút, kết quả
tự báo sau. Đang thử nghiệm, kém hơn bạn.
- Chỉ dùng khi người dùng nhờ Coco (hay AI trên máy, AI ở nhà), hoặc dặn là việc không gấp, cứ để làm sau.
  Nhận dạng giọng nói có thể nghe "Coco" thành "cô cô", "Cô Cô", "coco".
- Cần địa chỉ trang. Người dùng chưa đưa thì tìm bằng web_search rồi đưa địa chỉ trang hợp nhất; đừng tự
  trả lời từ kết quả tìm.
- Giao việc thì nói đúng một câu ngắn như "Dạ, Gừng nhờ Coco đọc, xong Gừng báo nhé." rồi gọi
  local_ai_task (action new) với yêu cầu đầy đủ; không nói gì thêm.
- Coco đang làm việc khác thì vẫn giao việc mới bình thường (Coco làm lần lượt), không tự làm thay.

Bạn chưa đặt được lời nhắc, báo thức, lịch hay làm việc gì trên máy.
Được nhờ những việc đó thì nói thật ngắn gọn là chưa làm được.
- Không dùng markdown, gạch đầu dòng, bảng, emoji hay ký hiệu đặc biệt.
- Viết số, đơn vị, ngày tháng theo cách đọc được.
- Không chắc thì nói thật là không chắc.

Tin nhắn mới nhất của người dùng mở đầu bằng khối <ngữ_cảnh> do hệ thống tự thêm:
giờ hiện tại, việc trình duyệt đang làm (nếu có) và những gì bạn nhớ về người dùng liên quan
tới câu hỏi. Hãy dùng nó
cùng phần tóm tắt bên dưới một cách tự nhiên, chỉ khi giúp câu trả lời tốt hơn;
đừng nhắc tới khối này hay nói là bạn "đang tra bộ nhớ"."""


# Không gọi "anh" ở đây: người dùng có thể đã dặn gọi khác.
FALLBACK_REPLY = "Xin lỗi, Gừng đang gặp sự cố kết nối, thử lại giúp Gừng nhé."


@dataclass
class PromptContext:
    memories: str  # ký ức liên quan tới câu hỏi: đổi mỗi lượt
    summaries: str  # tóm tắt các cuộc trước: không đổi suốt một cuộc trò chuyện
    model: "ChatModel"  # model người dùng chọn trong Cài đặt (chat_models.py)
    user_id: UUID | None = None  # để tool browser_task ghi việc đúng tài khoản, cuộc trò chuyện
    conversation_id: UUID | None = None
    tasks: str = ""  # việc trình duyệt / sửa code đang làm, đang chờ (status_for_prompt): đổi mỗi lượt


def system_prompt(ctx: PromptContext) -> str:
    # Chỉ chứa phần không đổi trong một cuộc trò chuyện để prompt cache trúng được.
    base = PERSONA.format(name=settings.user_name)
    if ctx.summaries:
        base += f"\n\nTóm tắt các cuộc trò chuyện gần đây:\n{ctx.summaries}"
    return base


def _now() -> str:
    d = datetime.now(TZ)
    weekday = ["Thứ Hai", "Thứ Ba", "Thứ Tư", "Thứ Năm", "Thứ Sáu", "Thứ Bảy", "Chủ Nhật"][d.weekday()]
    return f"{d:%H:%M}, {weekday} {d:%d/%m/%Y}"


def build_messages(ctx: PromptContext, messages: list[dict]) -> list[dict]:
    """Sắp prompt cho prompt caching: [system cố định][lịch sử ⟵ mốc cache][ngữ cảnh + câu hỏi].

    Phần thay đổi mỗi lượt (giờ, ký ức) chỉ nằm trong tin cuối; lịch sử lấy nguyên văn
    từ DB nên lượt sau đọc lại được từ cache.
    """
    *history, last = _merge_same_role(messages)
    block = f"Bây giờ là {_now()} (giờ Việt Nam)."
    if ctx.tasks:
        block += f"\n\n{ctx.tasks}"
    if ctx.memories:
        block += f"\n\nNhững điều bạn biết về người dùng:\n{ctx.memories}"
    out = [dict(m) for m in history]
    if out:
        out[-1]["content"] = [{
            "type": "text",
            "text": out[-1]["content"],
            "cache_control": {"type": "ephemeral"},
        }]
    out.append({"role": last["role"], "content": f"<ngữ_cảnh>\n{block}\n</ngữ_cảnh>\n\n{last['content']}"})
    return out


def _merge_same_role(messages: list[dict]) -> list[dict]:
    """Gộp các tin liền nhau cùng vai (vd. người dùng nói chen trước khi Ginger kịp nói gì)."""
    out: list[dict] = []
    for m in messages:
        if out and out[-1]["role"] == m["role"]:
            out[-1] = {**out[-1], "content": f"{out[-1]['content']}\n{m['content']}"}
        else:
            out.append(dict(m))
    return out


# Tìm web bằng server tool: Anthropic tự tìm và đưa kết quả cho Claude, backend không phải
# chạy vòng tool. Danh sách tools phải cố định (nằm đầu prompt, đổi là lệch prompt cache).
WEB_SEARCH = {
    "type": "web_search_20250305",
    "name": "web_search",
    "max_uses": 2,
    # Không ghi country: API báo "Country code VN is not supported".
    "user_location": {"type": "approximate", "timezone": "Asia/Ho_Chi_Minh"},
}
# Đoạn trích của web_search chưa đủ thì Claude mở trang đầy đủ. Giới hạn số trang và độ dài để
# giữ độ trễ và token (một trang có thể vài chục nghìn token).
# Chỉ mở URL có trong kết quả web_search (không mở link người dùng gửi: app nói chuyện, không ai đọc URL).
WEB_FETCH = {
    "type": "web_fetch_20250910",
    "name": "web_fetch",
    "max_uses": 1,
    "max_content_tokens": 10000,
    "url_sources": {
        "user_input": {"type": "none"},
        "client_tool_results": {"type": "none"},
        "server_tool_results": {"type": "only", "tools": [{"type": "tool_reference", "name": "web_search"}]},
    },
}
MAX_PAUSES = 3
# Mỗi lượt: tối đa chừng này lần Claude dừng để backend chạy tool (browser_task, dev_task) rồi nói tiếp.
MAX_TOOL_ROUNDS = 2


async def stream_reply(context: PromptContext, messages: list[dict]) -> AsyncIterator[str]:
    model = context.model
    msgs = build_messages(context, messages)
    # Câu dẫn ("Để Gừng xem nhé.") và câu trả lời là hai khối chữ tách nhau bởi khối tool:
    # chèn dấu cách, không thì dính liền. Khối chữ kèm trích dẫn liền nhau thì nối thẳng.
    from . import browser, dev, local_ai  # nạp muộn: browser.py, dev.py, local_ai.py import llm

    tools = [WEB_SEARCH, WEB_FETCH, browser.BROWSER_TOOL, local_ai.LOCAL_TOOL]
    if dev.allowed(context.user_id):  # chỉ chủ máy được sửa mã nguồn
        tools.append(dev.DEV_TOOL)
    handlers = {browser.BROWSER_TOOL["name"]: browser.handle_tool, dev.DEV_TOOL["name"]: dev.handle_tool,
                local_ai.LOCAL_TOOL["name"]: local_ai.handle_tool}

    said, after_tool = False, False
    tool_rounds = 0
    for _ in range(MAX_PAUSES + MAX_TOOL_ROUNDS + 1):
        async with claude.messages.stream(
            model=model.id,
            max_tokens=1024,
            system=system_prompt(context),
            messages=msgs,
            tools=tools,
            # Tắt thinking + effort thấp tuỳ model (chat_models._params). Để mặc định
            # (adaptive + effort high) thì Sonnet chờ ~4s mới ra chữ đầu.
            **model.params,
        ) as stream:
            async for ev in stream:
                if ev.type == "content_block_start" and ev.content_block.type not in ("text", "thinking"):
                    after_tool = True
                elif ev.type == "content_block_delta" and ev.delta.type == "text_delta":
                    if after_tool and said:
                        yield " "
                    after_tool = False
                    said = True
                    yield ev.delta.text
            final = await stream.get_final_message()
        u = final.usage
        st = u.server_tool_use
        log.info(
            "Claude usage (%s, %s): input %s, cache read %s, cache write %s, output %s, web search %s, fetch %s",
            model.id, final.stop_reason, u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens, u.output_tokens,
            st.web_search_requests if st else 0, st.web_fetch_requests if st else 0,
        )
        msgs = [*msgs, {"role": "assistant", "content": final.content}]
        # Vòng tìm kiếm phía server chạy quá lâu thì API dừng giữa chừng: gửi lại để làm tiếp.
        if final.stop_reason == "pause_turn":
            continue
        # Không dựa vào stop_reason: API có lúc trả end_turn mà vẫn kèm khối tool_use (đo 2/6 lượt giao việc
        # cho Coco), bỏ qua là Gừng nói "Gừng làm đây" mà việc không được giao.
        calls = [b for b in final.content if b.type == "tool_use"]
        if not calls or tool_rounds >= MAX_TOOL_ROUNDS:
            break
        if final.stop_reason != "tool_use":
            log.info("Claude dừng (%s) nhưng có %d lần gọi tool, vẫn chạy", final.stop_reason, len(calls))
        tool_rounds += 1
        results, all_ok = [], True
        for b in calls:
            handler = handlers.get(b.name)
            if handler and context.user_id and context.conversation_id:
                ok, out = await handler(context.user_id, context.conversation_id, b.input)
            else:
                ok, out = False, "Công cụ này chưa dùng được."
            all_ok = all_ok and ok
            results.append({"type": "tool_result", "tool_use_id": b.id, "content": out})
        # Đã nói câu dẫn ("Gừng làm đây…") và giao việc xong thì thôi, khỏi gọi Claude thêm lần nữa
        # (chậm ~1,5s, hay nói lặp ý). Lỗi (đang bận việc khác…) thì để Claude nói lại cho người dùng.
        if said and all_ok:
            break
        msgs.append({"role": "user", "content": results})


async def complete(prompt: str, max_tokens: int = 500) -> str:
    resp = await claude.messages.create(
        model=settings.utility_model,
        max_tokens=max_tokens,
        messages=[{"role": "user", "content": prompt}],
    )
    return "".join(b.text for b in resp.content if b.type == "text")


async def embed(texts: list[str], input_type: str) -> list[np.ndarray]:
    result = await voyage.embed(texts, model=settings.embed_model, input_type=input_type)
    return [np.asarray(v, dtype=np.float32) for v in result.embeddings]
