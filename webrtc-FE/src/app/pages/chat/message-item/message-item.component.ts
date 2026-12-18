import {
  ChangeDetectionStrategy,
  ChangeDetectorRef,
  Component,
  ElementRef,
  EventEmitter,
  Inject,
  Input,
  NgZone,
  OnChanges,
  OnDestroy,
  OnInit,
  Output,
  SimpleChanges,
  ViewChild,
} from '@angular/core';
import { Placement } from '@ng-bootstrap/ng-bootstrap';
import { CHAT_CONFIG, ChatConfig } from 'src/app/core/config/chat.config';
import { ChatMessage, messageHasText } from 'src/app/core/interfaces/chat';
import { fileIconFor } from '../message-composer/message-composer.component';
import { E2eeService } from 'src/app/core/crypto/e2ee.service';
import { Subscription, filter } from 'rxjs';

export interface MediaOpenEvent {
  url: string;
  type: string;
  /** Link that saves the file (falls back to `url` for legacy media). */
  downloadUrl?: string;
}

const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'pdf', 'file']);

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * One chat message: sender avatar, bubble (quote, media, text with Read more), reactions,
 * a hover action strip (quick reactions, full picker, reply, menu), a side reply button,
 * swipe-to-reply and long-press for touch.
 */
@Component({
  selector: 'app-message-item',
  templateUrl: './message-item.component.html',
  styleUrls: ['./message-item.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MessageItemComponent implements OnInit, OnChanges, OnDestroy {
  @Input() message!: ChatMessage;
  @Input() mine = false;
  @Input() isGroup = false;
  /** First bubble of a run from the same sender (shows the name in groups, bubble tail). */
  @Input() first = true;
  @Input() senderName = '';
  @Input() senderAvatar: string | undefined = '';
  @Input() replyAuthor = '';
  /** 1:1 chats: sent/seen ticks on own messages. */
  @Input() showTicks = false;
  @Input() highlighted = false;
  @Input() searchHit = false;
  @Input() searchTerm = '';
  /** Read-only rendering (meeting chat panel): no strip, no reply, no swipe. */
  @Input() compact = false;
  @Input() myUserId = '';
  @Input() pinned = false;
  /** Names of the people this message @mentions (shown highlighted). */
  @Input() mentionNames: string[] = [];

  @Output() reply = new EventEmitter<ChatMessage>();
  @Output() react = new EventEmitter<string>();
  @Output() copy = new EventEmitter<ChatMessage>();
  @Output() forward = new EventEmitter<ChatMessage>();
  @Output() remove = new EventEmitter<ChatMessage>();
  @Output() edit = new EventEmitter<ChatMessage>();
  @Output() togglePin = new EventEmitter<ChatMessage>();
  @Output() toggleSave = new EventEmitter<ChatMessage>();
  @Output() copyLink = new EventEmitter<ChatMessage>();
  @Output() quoteClick = new EventEmitter<string>();
  @Output() avatarClick = new EventEmitter<string>();
  @Output() openMedia = new EventEmitter<MediaOpenEvent>();

  @ViewChild('bubble', { static: true }) bubble!: ElementRef<HTMLElement>;
  @ViewChild('swipeIcon', { static: true }) swipeIcon!: ElementRef<HTMLElement>;
  @ViewChild('clip') clip?: ElementRef<HTMLVideoElement>;

  readonly quickReactions: string[];
  readonly readMoreChars: number;

  expanded = false;
  stripBelow = false;
  /** Strip forced visible: long-press on touch, menu or picker open. */
  stripPinned = false;
  menuOpen = false;
  pickerOpen = false;
  pickerAnchor: HTMLElement | null = null;
  videoPlaying = false;

  private attachmentSub?: Subscription;
  private touchCleanup: (() => void) | null = null;
  private dismissCleanup: (() => void) | null = null;

  constructor(
    @Inject(CHAT_CONFIG) config: ChatConfig,
    private host: ElementRef<HTMLElement>,
    private zone: NgZone,
    private cdr: ChangeDetectorRef,
    private e2ee: E2eeService,
  ) {
    this.quickReactions = config.quickReactions.slice(0, 4);
    this.readMoreChars = config.readMoreChars;
  }

  ngOnInit(): void {
    // Encrypted attachments load in the background: redraw this bubble when its file is ready
    this.attachmentSub = this.e2ee.attachmentChanged$
      .pipe(filter((id) => !!id && id === String(this.message?._id)))
      .subscribe(() => this.cdr.markForCheck());
    if (!this.compact) {
      this.bindSwipe();
    }
  }

  ngOnChanges(changes: SimpleChanges): void {
    // A search match hidden behind "Read more" must be visible when jumped to
    if ((changes['searchHit'] || changes['searchTerm']) && this.searchHit && this.isLong && this.searchTerm) {
      const index = (this.message.content || '').toLowerCase().indexOf(this.searchTerm.trim().toLowerCase());
      if (index >= this.readMoreChars - 20) {
        this.expanded = true;
      }
    }
  }

  ngOnDestroy(): void {
    this.attachmentSub?.unsubscribe();
    this.pauseClip();
    this.touchCleanup?.();
    this.dismissCleanup?.();
  }

  get hasText(): boolean {
    return messageHasText(this.message);
  }

  get isLong(): boolean {
    return (this.message.content || '').length > this.readMoreChars;
  }

  get visibleText(): string {
    const text = this.message.content || '';
    return this.isLong && !this.expanded ? `${text.slice(0, this.readMoreChars).trimEnd()}…` : text;
  }

  /** Own text messages can be edited. */
  get canEdit(): boolean {
    return this.mine && this.message.type === 'text' && !this.message.isDeleted;
  }

  /** Footer (pin / save / edited / time / ticks) goes on its own row when it carries more than the time. */
  get hasFooterFlags(): boolean {
    return this.pinned || !!this.message.saved || !!this.message.editedAt;
  }

  get isRecording(): boolean {
    return this.message.type === 'recording' && !!this.message.recording;
  }

  /** Name + time above the bubble: incoming runs, and every recording (carries the "Recorded by" pill). */
  get showHead(): boolean {
    return !this.compact && ((!this.mine && this.first) || this.isRecording);
  }

  get isVisualMedia(): boolean {
    return this.message.type === 'image' || this.message.type === 'video';
  }

  /** Still frame for photos, and for videos that have a real thumbnail (not the video file itself). */
  get mediaPoster(): string {
    if (this.message.type === 'image') {
      return this.message.thumbnailUrl || this.message.fileUrl || '';
    }
    const thumb = this.message.thumbnailUrl || '';
    return thumb && thumb !== this.message.fileUrl ? thumb : '';
  }

  /** Bubbles that act as a card (document, recording). */
  get isCard(): boolean {
    return this.message.type === 'pdf' || this.message.type === 'file' || this.isRecording;
  }

  /** Time / ticks on their own row instead of floating at the end of the text. */
  get footRow(): boolean {
    return this.hasFooterFlags || this.isVisualMedia || this.isCard;
  }

  /** "PNG image", "PDF document", "DOCX file". */
  get typeLabel(): string {
    const type = this.message.type;
    if (type === 'pdf') {
      return 'PDF document';
    }
    const fromMime = (this.message.mimeType || '').split('/')[1]?.split(/[+;.-]/)[0] || '';
    const fromName = /\.([a-z0-9]{1,6})$/i.exec(this.fileName())?.[1] || '';
    const ext = (fromName || fromMime).toUpperCase().replace('JPEG', 'JPG');
    if (type === 'image') {
      return ext ? `${ext} image` : 'Image';
    }
    if (type === 'video') {
      return ext ? `${ext} video` : 'Video';
    }
    return ext ? `${ext} file` : 'File';
  }

  /** Finished call, from my side: I placed it → outgoing. */
  get callLabel(): string {
    const call = this.message.call;
    if (!call) {
      return '';
    }
    if (call.mode === 'meetNow') {
      return 'Meeting';
    }
    return `${this.mine ? 'Outgoing' : 'Incoming'} ${call.callType === 'video' ? 'video' : 'voice'} call`;
  }

  get callDuration(): string {
    const total = Math.max(0, Math.round(this.message.call?.duration || 0));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h) return `${h}h ${m}m`;
    if (m) return `${m}m ${s}s`;
    return `${s}s`;
  }

  /** Menus flip up / sideways when there is no room below (always inside the viewport). */
  get menuPlacement(): Placement[] {
    return this.mine
      ? ['bottom-end', 'top-end', 'left-bottom', 'left-top']
      : ['bottom-start', 'top-start', 'right-bottom', 'right-top'];
  }

  get statusLabel(): string {
    switch (this.message.status) {
      case 'seen': return this.isGroup ? 'Seen by everyone' : 'Seen';
      case 'delivered': return 'Delivered';
      default: return 'Sent';
    }
  }

  /** Text with @mentions wrapped (escaped first, so it is safe for [innerHTML]). */
  get mentionHtml(): string {
    const names = (this.mentionNames || []).filter(Boolean).sort((a, b) => b.length - a.length);
    const safe = escapeHtml(this.visibleText);
    if (!names.length) {
      return safe;
    }
    const pattern = new RegExp(`@(${names.map((n) => escapeRegExp(escapeHtml(n))).join('|')})`, 'g');
    return safe.replace(pattern, (m) => `<span class="mention">${m}</span>`);
  }

  get senderId(): string {
    return String(this.message.user?._id || this.message.userId || '');
  }

  get reactions(): { emoji: string; count: number; mine: boolean }[] {
    const list = this.message.reactions || [];
    const byEmoji = new Map<string, { emoji: string; count: number; mine: boolean }>();
    for (const r of list) {
      const entry = byEmoji.get(r.emoji) || { emoji: r.emoji, count: 0, mine: false };
      entry.count++;
      entry.mine = entry.mine || String(r.userId) === this.myUserId;
      byEmoji.set(r.emoji, entry);
    }
    return [...byEmoji.values()];
  }

  get quoteText(): string {
    const reply = this.message.replyTo;
    if (!reply) {
      return '';
    }
    return reply.type === 'text' || !reply.type ? reply.content : reply.type.charAt(0).toUpperCase() + reply.type.slice(1);
  }

  toggleExpanded(event: Event): void {
    event.stopPropagation();
    this.expanded = !this.expanded;
  }

  /** Flip the strip below the bubble when there is no room above it in the scroll area. */
  onHover(): void {
    if (this.compact) {
      return;
    }
    const scroller = this.host.nativeElement.closest('.messages, .mchat__list') as HTMLElement | null;
    const top = this.bubble.nativeElement.getBoundingClientRect().top;
    const limit = (scroller?.getBoundingClientRect().top ?? 0) + 52;
    const below = top < limit;
    if (below !== this.stripBelow) {
      this.stripBelow = below;
      this.cdr.markForCheck();
    }
  }

  onLongPress(): void {
    if (this.compact) {
      return;
    }
    this.onHover();
    this.stripPinned = true;
    this.listenForDismiss();
    this.cdr.markForCheck();
  }

  /** While a long-press strip is open, a tap anywhere else closes it (listener only exists then). */
  private listenForDismiss(): void {
    this.dismissCleanup?.();
    const handler = (event: Event) => {
      if (this.menuOpen || this.pickerOpen || this.host.nativeElement.contains(event.target as Node)) {
        return;
      }
      this.zone.run(() => {
        this.stripPinned = false;
        this.cdr.markForCheck();
      });
      this.dismissCleanup?.();
    };
    this.zone.runOutsideAngular(() => {
      document.addEventListener('touchstart', handler, { capture: true, passive: true });
      document.addEventListener('mousedown', handler, { capture: true });
    });
    this.dismissCleanup = () => {
      document.removeEventListener('touchstart', handler, { capture: true } as any);
      document.removeEventListener('mousedown', handler, { capture: true } as any);
      this.dismissCleanup = null;
    };
  }

  sendReaction(emoji: string): void {
    this.react.emit(emoji);
    this.stripPinned = false;
  }

  openPicker(anchor: HTMLElement): void {
    this.pickerAnchor = anchor;
    this.pickerOpen = true;
  }

  onPicked(emoji: string): void {
    this.pickerOpen = false;
    this.stripPinned = false;
    this.react.emit(emoji);
  }

  closePicker(): void {
    this.pickerOpen = false;
  }

  onMenuOpenChange(open: boolean): void {
    this.menuOpen = open;
    if (!open) {
      this.stripPinned = false;
    }
  }

  onReply(): void {
    this.stripPinned = false;
    this.reply.emit(this.message);
  }

  openFile(type: string): void {
    if (this.message.fileUrl) {
      this.openMedia.emit({ url: this.message.fileUrl, type, downloadUrl: this.downloadHref || undefined });
    } else if (this.attachmentState === 'idle' || this.attachmentState === 'failed') {
      void this.e2ee.loadAttachment(this.message as any).then(() => {
        if (this.message.fileUrl) this.openMedia.emit({ url: this.message.fileUrl, type, downloadUrl: this.downloadHref || undefined });
      });
      this.cdr.markForCheck();
    }
  }

  /** Encrypted attachment not downloaded yet: idle (large file, on request) / loading / failed. */
  get attachmentState(): string {
    const m = this.message as any;
    return m?.e2eeFile && m.e2eeFileState !== 'ready' ? m.e2eeFileState || 'idle' : '';
  }

  loadAttachment(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    void this.e2ee.loadAttachment(this.message as any);
    this.cdr.markForCheck();
  }

  /** Center play: watch the clip in the bubble. Overlay play: open the lightbox. */
  toggleInlinePlay(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    const el = this.clip?.nativeElement;
    if (!el) {
      return;
    }
    if (el.paused) {
      void el.play().catch(() => this.onVideoPause());
    } else {
      el.pause();
    }
  }

  openPreview(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    this.pauseClip();
    this.openFile('video');
  }

  onVideoPlay(): void {
    this.videoPlaying = true;
    this.cdr.markForCheck();
  }

  onVideoPause(): void {
    this.videoPlaying = false;
    this.cdr.markForCheck();
  }

  private pauseClip(): void {
    this.clip?.nativeElement.pause();
    this.videoPlaying = false;
  }

  /** Download link for media messages ('' for text/call/system messages). */
  get downloadHref(): string {
    return MEDIA_TYPES.has(this.message.type) ? this.message.downloadUrl || this.message.fileUrl || '' : '';
  }

  /** Pre-signed download links answer with "attachment"; legacy links open in a new tab instead. */
  get downloadTarget(): string | null {
    return this.message.downloadUrl ? null : '_blank';
  }

  fileIcon(): string {
    return fileIconFor(this.fileName(), this.message.type);
  }

  fileName(): string {
    if (this.message.fileName) {
      return this.message.fileName;
    }
    // Legacy links: last path segment, without a query string
    return decodeURIComponent((this.message.fileUrl || '').split('?')[0].split('/').pop() || 'Document');
  }

  /** Touch: drag the bubble right to reply (WhatsApp-style), with a horizontal reply cue. */
  private bindSwipe(): void {
    const el = this.bubble.nativeElement;
    const icon = this.swipeIcon.nativeElement;
    let startX = 0;
    let startY = 0;
    let dx = 0;
    let active = false;
    const reset = () => {
      el.style.transition = 'transform 0.18s ease';
      el.style.transform = '';
      icon.style.opacity = '0';
      icon.style.transform = 'translateY(-50%) scale(0.6)';
      dx = 0;
      active = false;
    };
    const start = (e: TouchEvent) => {
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      dx = 0;
      active = false;
      el.style.transition = '';
    };
    const move = (e: TouchEvent) => {
      const x = e.touches[0].clientX - startX;
      const y = e.touches[0].clientY - startY;
      if (!active && (Math.abs(y) > 12 || x < 8)) {
        return;
      }
      if (!active && x > Math.abs(y)) {
        active = true;
      }
      if (active) {
        dx = Math.min(Math.max(x, 0), 76);
        el.style.transform = `translateX(${dx}px)`;
        const progress = Math.min(dx / 56, 1);
        icon.style.opacity = String(progress);
        icon.style.transform = `translateY(-50%) scale(${0.6 + progress * 0.4})`;
      }
    };
    const end = () => {
      if (active && dx >= 56) {
        this.zone.run(() => this.onReply());
      }
      reset();
    };
    this.zone.runOutsideAngular(() => {
      el.addEventListener('touchstart', start, { passive: true });
      el.addEventListener('touchmove', move, { passive: true });
      el.addEventListener('touchend', end, { passive: true });
      el.addEventListener('touchcancel', reset, { passive: true });
    });
    this.touchCleanup = () => {
      el.removeEventListener('touchstart', start);
      el.removeEventListener('touchmove', move);
      el.removeEventListener('touchend', end);
      el.removeEventListener('touchcancel', reset);
    };
  }
}
