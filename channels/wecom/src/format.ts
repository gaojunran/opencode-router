export type WecomInbound = {
  chatId: string;
  messageId: string;
  text: string;
  msgtype: string;
  from: string | null;
  chattype: string | null;
  quoteText: string | null;
};

type UnknownRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const textOf = (value: unknown): string => {
  if (!isRecord(value)) return '';
  return typeof value.content === 'string' ? value.content.trim() : '';
};

const formatMixed = (value: unknown): string => {
  if (!isRecord(value) || !Array.isArray(value.msg_item)) return '';
  const parts: string[] = [];
  for (const item of value.msg_item) {
    if (!isRecord(item)) continue;
    if (item.msgtype === 'text') {
      const text = textOf(item.text);
      if (text) parts.push(text);
    } else if (item.msgtype === 'image') {
      parts.push('[图片]');
    }
  }
  return parts.join('\n').trim();
};

const fileLabel = (value: unknown): string => {
  if (!isRecord(value)) return '[文件]';
  const name = value.filename ?? value.file_name ?? value.name;
  return typeof name === 'string' && name.trim() ? `[文件: ${name.trim()}]` : '[文件]';
};

export const formatQuoteContent = (quote: unknown): string | null => {
  if (!isRecord(quote)) return null;
  const msgtype = typeof quote.msgtype === 'string' ? quote.msgtype : 'unknown';
  let content = '';
  switch (msgtype) {
    case 'text':
      content = textOf(quote.text);
      break;
    case 'mixed':
      content = formatMixed(quote.mixed);
      break;
    case 'voice':
      content = textOf(quote.voice);
      break;
    case 'image':
      content = '[图片]';
      break;
    case 'file':
      content = fileLabel(quote.file);
      break;
    case 'video':
      content = '[视频]';
      break;
    default:
      content = `[${msgtype}消息]`;
  }
  return content.trim() || `[${msgtype}消息]`;
};

export const formatMainContent = (body: UnknownRecord): string => {
  const msgtype = typeof body.msgtype === 'string' ? body.msgtype : 'unknown';
  let content = '';
  switch (msgtype) {
    case 'text':
      content = textOf(body.text);
      break;
    case 'mixed':
      content = formatMixed(body.mixed);
      break;
    case 'voice':
      content = textOf(body.voice);
      break;
    case 'image':
      content = '[图片]';
      break;
    case 'file':
      content = fileLabel(body.file);
      break;
    case 'video':
      content = '[视频]';
      break;
    default:
      content = `[${msgtype}消息]`;
  }
  return content.trim() || `[${msgtype}消息]`;
};

export const formatWecomInbound = (body: unknown): WecomInbound | null => {
  if (!isRecord(body)) return null;
  const from = isRecord(body.from) && typeof body.from.userid === 'string' ? body.from.userid : null;
  const chatId = typeof body.chatid === 'string' && body.chatid.trim()
    ? body.chatid.trim()
    : from;
  if (!chatId) return null;
  const messageId = typeof body.msgid === 'string' && body.msgid.trim()
    ? body.msgid.trim()
    : `${chatId}:${Date.now()}`;
  const main = formatMainContent(body);
  const quoteText = formatQuoteContent(body.quote);
  const text = quoteText ? `[引用消息]\n${quoteText}\n\n${main}` : main;
  return {
    chatId,
    messageId,
    text,
    msgtype: typeof body.msgtype === 'string' ? body.msgtype : 'unknown',
    from,
    chattype: typeof body.chattype === 'string' ? body.chattype : null,
    quoteText,
  };
};
