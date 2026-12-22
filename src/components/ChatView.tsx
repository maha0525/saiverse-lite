import { Paperclip, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent } from "react";
import type { ChatStatusTone } from "../chatService";
import { isRegenerable, noticeSummary, rowDisplay } from "../conversationPage";
import type { AppSettings, ChatMessage, ConversationThread, ImageAttachment, Persona } from "../domain";
import { formatLoadingElapsedMessage, type LiteRtEngineStatus } from "../llm/litertEngine";
import { loadDraft, saveDraft } from "../onboarding";
import { ImportResumePanel } from "./ImportResumePanel";
import { MessageImages, type ReadImage } from "./MessageImages";
import { ThreadManagerDialog } from "./ThreadManagerDialog";

interface ChatViewProps {
  persona: Persona;
  settings: AppSettings;
  threads: ConversationThread[];
  activeThreadId: string | null;
  messages: ChatMessage[];
  /** Older rows of the thread are not on the screen yet. */
  hasOlder: boolean;
  /** The persona's pack import stopped partway, so it cannot be talked to. */
  importing: boolean;
  importBusy: boolean;
  /** What a running Metabolism is doing. Empty when none runs. */
  metabolismText: string;
  metabolismError: string | null;
  metabolismNotice: string | null;
  streamingText: string;
  status: string;
  statusTone: ChatStatusTone;
  sending: boolean;
  /**
   * このペルソナが端末内モデル (litert-local) を使っていて、かつそのモデルの読み込み
   * 状況に関係があるときだけ非 null になる (無関係なペルソナを見ているときは null — 呼び出し元の
   * App.tsx が判定する)。「送信中だから待つ」(sending) とは別の「モデル準備中だから待つ」理由。
   */
  localModelStatus: LiteRtEngineStatus | null;
  onRetryLocalModel(): void;
  onSelectThread(id: string): void;
  onCreateThread(): void;
  onDeleteThreads(ids: string[]): Promise<boolean>;
  onSend(text: string, attachments?: ImageAttachment[]): Promise<boolean>;
  onEdit(message: ChatMessage, content: string): Promise<boolean>;
  onReplyAgain(message: ChatMessage): Promise<void>;
  onDeleteMessage(message: ChatMessage): Promise<void>;
  onRegenerate(): Promise<void>;
  onLoadOlder(): Promise<void>;
  onResumeImport(): void;
  onDismissMetabolismNotice(): void;
  onReadImage: ReadImage;
}

function time(value: number): string {
  return new Intl.DateTimeFormat("ja-JP", { hour: "2-digit", minute: "2-digit" }).format(value);
}

const EDITOR_MAX_ROWS = 14;

/** Return true when a composer keydown should send the message (Ctrl+Enter / Cmd+Enter, outside IME composition). */
export function shouldSubmitOnKeyDown(event: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  nativeEvent: { isComposing: boolean };
}): boolean {
  return event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.nativeEvent.isComposing;
}

const MAX_ATTACHMENTS = 4;
/** Longest edge kept for an attached image; phone photos shrink to this before they are stored or sent. */
const MAX_IMAGE_EDGE = 1568;

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("画像を読み込めませんでした"));
    reader.readAsDataURL(file);
  });
}

// Formats every vision provider here accepts as-is. Anything else the browser
// can decode (BMP, AVIF, ...) goes through the canvas path and becomes PNG.
const INLINE_PASSTHROUGH_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

async function readImageFile(file: File): Promise<ImageAttachment | null> {
  if (!file.type.startsWith("image/")) return null;
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
    if (scale >= 1 && file.size <= 1_500_000 && INLINE_PASSTHROUGH_TYPES.has(file.type)) {
      bitmap.close();
      return { dataUrl: await readAsDataUrl(file), mimeType: file.type, name: file.name };
    }
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) {
      bitmap.close();
      return null;
    }
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const mimeType = file.type === "image/png" ? "image/png" : "image/jpeg";
    return { dataUrl: canvas.toDataURL(mimeType, 0.85), mimeType, name: file.name };
  } catch (error) {
    console.warn("[SAIVerse Lite][chat] attachment could not be prepared", { name: file.name, error });
    return null;
  }
}

export function MessageEditor({ content, disabled, onSave, onCancel }: { content: string; disabled: boolean; onSave(content: string): Promise<boolean>; onCancel(): void }) {
  const [draft, setDraft] = useState(content);
  const [saving, setSaving] = useState(false);
  const next = draft.trim();
  const save = async () => {
    setSaving(true);
    if (!await onSave(next)) setSaving(false);
  };
  return (
    <div className="message-editor">
      <textarea aria-label="発言を編集" value={draft} rows={Math.min(EDITOR_MAX_ROWS, content.split("\n").length + 1)} onChange={(event) => setDraft(event.target.value)} autoFocus />
      <div className="form-actions">
        <button className="button" onClick={() => void save()} disabled={disabled || saving || !next || next === content}>保存</button>
        <button className="button secondary" onClick={onCancel} disabled={saving}>やめる</button>
      </div>
    </div>
  );
}

export function MessageBubble({ message, persona, settings, disabled, replyDisabled, onEdit, onReplyAgain, onDelete, onReadImage }: { message: ChatMessage; persona: Persona; settings: AppSettings; disabled: boolean; replyDisabled: boolean; onEdit(message: ChatMessage, content: string): Promise<boolean>; onReplyAgain(message: ChatMessage): Promise<void>; onDelete(message: ChatMessage): Promise<void>; onReadImage: ReadImage }) {
  const [editing, setEditing] = useState(false);
  const display = rowDisplay(message);
  if (display === "hidden") return null;
  if (display === "notice") {
    const imageDataUrl = typeof message.metadata.imageDataUrl === "string" ? message.metadata.imageDataUrl : null;
    return (
      <details className="tool-result">
        <summary>{noticeSummary(message)}</summary>
        {imageDataUrl && <img src={imageDataUrl} alt="AIがツールで生成した画像" />}
        <MessageImages message={message} onReadImage={onReadImage} />
        {message.content && <pre>{message.content}</pre>}
      </details>
    );
  }
  const userName = settings.userName.trim() || "あなた";
  const label = message.role === "user" ? userName : persona.name;
  const save = async (content: string) => {
    const saved = await onEdit(message, content);
    if (saved) setEditing(false);
    return saved;
  };
  return (
    <article className={`message-row ${message.role}`}>
      <div className="message-avatar" aria-hidden="true">
        {message.role === "assistant" && persona.avatarDataUrl
          ? <img src={persona.avatarDataUrl} alt="" />
          : message.role === "user" && settings.userAvatarDataUrl
            ? <img src={settings.userAvatarDataUrl} alt="" />
            : label.slice(0, 1)}
      </div>
      <div className={editing ? "message-body editing" : "message-body"}>
        <div className="message-meta"><strong>{label}</strong><time>{time(message.createdAt)}</time>{message.editedAt && <span>編集済み</span>}</div>
        {editing
          ? <MessageEditor content={message.content} disabled={disabled} onSave={save} onCancel={() => setEditing(false)} />
          : message.content.trim() && <div className="message-content">{message.content}</div>}
        <MessageImages message={message} onReadImage={onReadImage} />
        {!editing && <div className="message-actions">
          <button className="text-button compact" onClick={() => setEditing(true)} disabled={disabled}>編集</button>
          {message.role === "user" && <button className="text-button compact" onClick={() => void onReplyAgain(message)} disabled={replyDisabled}>ここから話し直す</button>}
          <button className="text-button compact danger" onClick={() => void onDelete(message)} disabled={disabled}>削除</button>
        </div>}
      </div>
    </article>
  );
}

export function ChatView(props: ChatViewProps) {
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<ImageAttachment[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [threadManagerOpen, setThreadManagerOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [loadingOlder, setLoadingOlder] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const activeThreadRef = useRef(props.activeThreadId);
  activeThreadRef.current = props.activeThreadId;
  // Distance from the bottom, kept while older rows are added above what is being read.
  const keptDistance = useRef<number | null>(null);
  const scrolledThread = useRef<string | null>(null);
  const newest = props.messages.at(-1);
  const newestThreadId = newest?.threadId ?? null;
  useEffect(() => {
    // Compared on the rows, not activeThreadId: that changes first, while the old thread's rows are still on the screen.
    const threadChanged = scrolledThread.current !== newestThreadId;
    scrolledThread.current = newestThreadId;
    // A long thread opens at its end, not with a scroll through every row on the way down.
    bottomRef.current?.scrollIntoView({ behavior: threadChanged ? "auto" : "smooth" });
  }, [newestThreadId, newest?.id, props.streamingText]);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (keptDistance.current === null || !list) return;
    list.scrollTop = list.scrollHeight - keptDistance.current;
    keptDistance.current = null;
  }, [props.messages]);
  useEffect(() => { setThreadManagerOpen(false); }, [props.persona.id]);

  const loadOlder = async () => {
    const list = listRef.current;
    if (loadingOlder) return;
    keptDistance.current = list ? list.scrollHeight - list.scrollTop : null;
    setLoadingOlder(true);
    try {
      await props.onLoadOlder();
    } finally {
      setLoadingOlder(false);
    }
  };

  // 端末内モデルの読み込み中だけ、経過秒数の表示を1秒ごとに更新する
  // (進捗率は取得できないため、正直に出せるのは経過時間だけ — docs/gemma4_on_device.md §15.4)。
  const localModelLoading = props.localModelStatus?.status === "loading";
  const localModelLoadingStartedAt = props.localModelStatus?.startedAt;
  useEffect(() => {
    if (!localModelLoading) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [localModelLoading, localModelLoadingStartedAt]);

  // 打ちかけの言葉をスレッドごとに端末へ自動保存 (事故で閉じても消えない)
  useEffect(() => {
    setDraft(props.activeThreadId ? loadDraft(`composer.${props.activeThreadId}`) : "");
    setAttachments([]);
  }, [props.activeThreadId]);
  useEffect(() => {
    if (!props.activeThreadId) return;
    const timer = setTimeout(() => saveDraft(`composer.${props.activeThreadId}`, draft), 400);
    return () => clearTimeout(timer);
  }, [draft, props.activeThreadId]);

  const pickImages = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = [...(event.target.files ?? [])];
    event.target.value = "";
    if (files.length === 0) return;
    const threadId = props.activeThreadId;
    // Cap the batch before decoding anything: decoding is the expensive part
    // (full-resolution bitmaps), so slicing the finished results would still
    // pay for images that can never be kept.
    const remaining = MAX_ATTACHMENTS - attachments.length;
    if (remaining <= 0) return;
    const prepared = (await Promise.all(files.slice(0, remaining).map(readImageFile))).filter((item): item is ImageAttachment => item !== null);
    // Decoding and resizing are async: if the user moved to another thread
    // while they ran, the images belong to the conversation they were picked
    // in. Dropping them here keeps one persona's images out of another's chat.
    if (activeThreadRef.current !== threadId) return;
    if (prepared.length > 0) setAttachments((current) => [...current, ...prepared].slice(0, MAX_ATTACHMENTS));
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const text = draft.trim();
    const threadId = props.activeThreadId;
    if ((!text && attachments.length === 0) || props.sending || !threadId) return;
    const sentAttachments = attachments;
    setDraft("");
    setAttachments([]);
    saveDraft(`composer.${threadId}`, "");
    const sent = await props.onSend(text, sentAttachments.length > 0 ? sentAttachments : undefined);
    if (!sent) {
      saveDraft(`composer.${threadId}`, text);
      if (activeThreadRef.current === threadId) {
        setDraft(text);
        setAttachments(sentAttachments);
        requestAnimationFrame(() => composerRef.current?.focus());
      }
    }
  };
  const keyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (shouldSubmitOnKeyDown(event)) {
      event.preventDefault();
      void submit();
    }
  };
  const header = (
    <div className="persona-heading">
      <div className="large-avatar">{props.persona.avatarDataUrl ? <img src={props.persona.avatarDataUrl} alt="" /> : props.persona.name.slice(0, 1)}</div>
      <div><h1 id="chat-title">{props.persona.name}</h1><p>{props.persona.description}</p></div>
    </div>
  );
  if (props.importing) {
    return (
      <section className="view chat-view" aria-labelledby="chat-title">
        <header className="view-header chat-header">{header}</header>
        <div className="message-list"><ImportResumePanel personaName={props.persona.name} busy={props.importBusy} onResume={props.onResumeImport} /></div>
      </section>
    );
  }
  return (
    <section className="view chat-view" aria-labelledby="chat-title">
      <header className="view-header chat-header">
        {header}
        <div className="thread-controls">
          <label>
            <span className="sr-only">スレッド</span>
            <select value={props.activeThreadId ?? ""} onChange={(event) => props.onSelectThread(event.target.value)}>
              {props.threads.map((thread) => <option key={thread.id} value={thread.id}>{thread.title}</option>)}
            </select>
          </label>
          <button className="button secondary" onClick={props.onCreateThread}>新しい会話</button>
          <button className="text-button danger thread-manage-button" disabled={props.sending} onClick={() => setThreadManagerOpen(true)}>会話を整理</button>
        </div>
      </header>
      <div className="message-list" aria-live="polite" ref={listRef}>
        {props.hasOlder && <div className="older-rows"><button type="button" className="text-button" onClick={() => void loadOlder()} disabled={loadingOlder}>{loadingOlder ? "読み込んでいます…" : "前の発言を読み込む"}</button></div>}
        {props.messages.length === 0 && !props.hasOlder && !props.streamingText && (
          <div className="empty-state"><span>ここから始まる</span><h2>{props.persona.name}との新しい時間</h2><p>会話も記憶も、この端末の中に保存されます。</p></div>
        )}
        {props.messages.map((message) => <MessageBubble key={message.id} message={message} persona={props.persona} settings={props.settings} disabled={props.sending} replyDisabled={props.sending || localModelLoading} onEdit={props.onEdit} onReplyAgain={props.onReplyAgain} onDelete={props.onDeleteMessage} onReadImage={props.onReadImage} />)}
        {props.streamingText && (
          <article className="message-row assistant streaming">
            <div className="message-avatar" aria-hidden="true">{props.persona.avatarDataUrl ? <img src={props.persona.avatarDataUrl} alt="" /> : props.persona.name.slice(0, 1)}</div>
            <div className="message-body"><div className="message-meta"><strong>{props.persona.name}</strong></div><div className="message-content">{props.streamingText}<span className="cursor" /></div></div>
          </article>
        )}
        {props.status && (
          <div
            className={props.statusTone === "warning" ? "chat-status warning" : "chat-status"}
            role="status"
            aria-live="polite"
          >
            {props.status}
          </div>
        )}
        <div ref={bottomRef} />
      </div>
      <footer className="composer-wrap">
        {props.metabolismText && props.metabolismText !== props.status && <div className="chat-status" role="status" aria-live="polite">{props.metabolismText}</div>}
        {props.metabolismError && <div className="metabolism-notice error" role="alert"><span>{props.metabolismError}</span></div>}
        {props.metabolismNotice && (
          <div className="metabolism-notice" role="status">
            <span>{props.metabolismNotice}</span>
            <button type="button" className="notice-close" onClick={props.onDismissMetabolismNotice} aria-label="閉じる"><X size={15} /></button>
          </div>
        )}
        {localModelLoading && (
          <div className="chat-status warning" role="status" aria-live="polite">
            {formatLoadingElapsedMessage(localModelLoadingStartedAt ?? now, now)}
          </div>
        )}
        {props.localModelStatus?.status === "error" && (
          <div className="chat-status error" role="alert" aria-live="assertive">
            <span>端末内モデルの読み込みに失敗しました：{props.localModelStatus.error ?? "不明なエラー"}</span>
            <button type="button" className="text-button" onClick={props.onRetryLocalModel}>もう一度試す</button>
          </div>
        )}
        <div className="conversation-actions">
          <button className="text-button" onClick={() => void props.onRegenerate()} disabled={props.sending || localModelLoading || !props.messages.some(isRegenerable)}>最後の返答を再生成</button>
        </div>
        {attachments.length > 0 && (
          <div className="composer-attachments">
            {attachments.map((attachment, index) => (
              <span className="composer-attachment" key={`${attachment.name}-${index}`}>
                <img src={attachment.dataUrl} alt={attachment.name} />
                <button type="button" className="notice-close" onClick={() => setAttachments((current) => current.filter((_, itemIndex) => itemIndex !== index))} aria-label={`${attachment.name}を取り除く`}><X size={13} /></button>
              </span>
            ))}
          </div>
        )}
        <form className="composer" onSubmit={(event) => void submit(event)}>
          <input ref={fileInputRef} type="file" accept="image/*" multiple hidden onChange={(event) => void pickImages(event)} />
          <button type="button" className="attach-button" onClick={() => fileInputRef.current?.click()} disabled={props.sending || localModelLoading || !props.activeThreadId || attachments.length >= MAX_ATTACHMENTS} aria-label="画像を添付"><Paperclip size={19} /></button>
          <textarea
            ref={composerRef}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={keyDown}
            enterKeyHint="enter"
            placeholder={`${props.persona.name}に話しかける`}
            rows={1}
            disabled={props.sending || localModelLoading || !props.activeThreadId}
            aria-label="メッセージ"
          />
          <button className="send-button" disabled={(!draft.trim() && attachments.length === 0) || props.sending || localModelLoading || !props.activeThreadId} aria-label="送信" aria-keyshortcuts="Control+Enter Meta+Enter">送る</button>
        </form>
      </footer>
      {threadManagerOpen && <ThreadManagerDialog threads={props.threads} busy={props.sending} onClose={() => setThreadManagerOpen(false)} onDelete={props.onDeleteThreads} />}
    </section>
  );
}
