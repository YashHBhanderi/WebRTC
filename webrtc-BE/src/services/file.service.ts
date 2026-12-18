import { signLegacyUrl } from "./legacy-files.service";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import storage from "./storage.service";
import Message from "../models/messageModel";
import { storageConfig } from "../config/storage";
import { IStoredFile } from "../models/storedFile.schema";
import { compatibleMimeTypes, readHead } from "../utils/file-signature";
import { AppError, ForbiddenError, NotFoundError } from "../utils/errors";

/**
 * App-level file rules on top of the storage service: what may be uploaded where, how objects
 * are named, who may attach them, and which URLs clients get.
 *
 * Object keys (prefix = STORAGE_KEY_PREFIX, e.g. "production"):
 *   {prefix}/users/{userId}/avatar/{uuid}.{ext}                                   profile pictures
 *   {prefix}/groups/{groupId}/avatar/{uuid}.{ext}                                 group photos
 *   {prefix}/conversations/{conversationId}/{images|videos|audio|documents}/{yyyy}/{mm}/{uuid}.{ext}
 *
 * The database stores keys, never URLs.
 *   Profile/group pictures  public objects with unguessable keys; clients load {s3BaseUrl}/{key}
 *                           (the bucket policy allows public reads of the avatar folders only).
 *   Chat attachments        private; every response carries pre-signed S3 URLs that expire: one to
 *                           view the file and one that downloads it under its original name.
 */

const MB = 1024 * 1024;
/** Largest chat attachment of any kind (photo, video, audio, PDF, document). */
export const MAX_ATTACHMENT_BYTES = 1024 * MB;

export type MediaKind = "image" | "video" | "audio" | "pdf" | "file";

interface KindRule {
    folder: string;
    maxBytes: number;
    /** Accepted MIME type → file extension used in the key. */
    types: Record<string, string>;
}

const IMAGE_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" };

export const MEDIA_RULES: Record<MediaKind, KindRule> = {
    image: { folder: "images", maxBytes: MAX_ATTACHMENT_BYTES, types: IMAGE_TYPES },
    video: { folder: "videos", maxBytes: MAX_ATTACHMENT_BYTES, types: { "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov" } },
    audio: {
        folder: "audio",
        maxBytes: MAX_ATTACHMENT_BYTES,
        types: {
            "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/m4a": "m4a",
            "audio/aac": "aac", "audio/ogg": "ogg", "audio/webm": "weba", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav",
        },
    },
    pdf: { folder: "documents", maxBytes: MAX_ATTACHMENT_BYTES, types: { "application/pdf": "pdf" } },
    // Documents and archives: shown as a file card with a download (never rendered inline)
    file: {
        folder: "files",
        maxBytes: MAX_ATTACHMENT_BYTES,
        types: {
            "application/zip": "zip",
            "application/x-zip-compressed": "zip",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
            "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
            "application/msword": "doc",
            "application/vnd.ms-excel": "xls",
            "application/vnd.ms-powerpoint": "ppt",
            "text/plain": "txt",
            "text/csv": "csv",
            "text/markdown": "md",
        },
    },
};

/** Type implied by the file name (browsers report these inconsistently, e.g. CSV as Excel). */
const EXTENSION_MIME: Record<string, string> = {
    zip: "application/zip",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    doc: "application/msword",
    xls: "application/vnd.ms-excel",
    ppt: "application/vnd.ms-powerpoint",
    txt: "text/plain",
    log: "text/plain",
    csv: "text/csv",
    md: "text/markdown",
};

const AVATAR_RULE: KindRule = { folder: "avatar", maxBytes: 5 * MB, types: IMAGE_TYPES };

/** AES-GCM adds a 16-byte tag; a little headroom for the client's framing. */
const ENCRYPTION_OVERHEAD_BYTES = 64;

/**
 * Outer cap for multer; the per-kind limits above are stricter. Includes the encryption overhead:
 * an attachment exactly at its limit grows by the GCM tag once encrypted and must still be accepted.
 */
export const MAX_UPLOAD_BYTES = Math.max(...Object.values(MEDIA_RULES).map((r) => r.maxBytes), AVATAR_RULE.maxBytes) + ENCRYPTION_OVERHEAD_BYTES;

const FOLDER_KIND: Record<string, MediaKind> = { images: "image", videos: "video", audio: "audio", documents: "pdf", files: "file" };

export type UploadTarget =
    | { purpose: "avatar"; userId: string }
    | { purpose: "group-avatar"; groupId: string }
    | { purpose: "message"; conversationId: string };

export interface StoredUpload {
    stored: IStoredFile;
    kind: MediaKind;
}

// ------------------------------------------------------------------ keys

const P = storageConfig.keyPrefix;
const OID = "[a-f0-9]{24}";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const EXT = "[a-z0-9]{2,5}";
const AVATAR_KEY = new RegExp(`^${P}/(users|groups)/(${OID})/avatar/${UUID}\\.${EXT}$`);
const MESSAGE_KEY = new RegExp(`^${P}/conversations/(${OID})/(images|videos|audio|documents|files)/\\d{4}/\\d{2}/${UUID}\\.${EXT}$`);

/** Only keys this service creates are ever served, attached or deleted. */
export function isManagedKey(key: string): boolean {
    return AVATAR_KEY.test(key) || MESSAGE_KEY.test(key);
}

function buildKey(target: UploadTarget, rule: KindRule, ext: string): string {
    const id = crypto.randomUUID();
    switch (target.purpose) {
        case "avatar":
            return `${P}/users/${target.userId}/avatar/${id}.${ext}`;
        case "group-avatar":
            return `${P}/groups/${target.groupId}/avatar/${id}.${ext}`;
        case "message": {
            const now = new Date();
            const month = String(now.getUTCMonth() + 1).padStart(2, "0");
            return `${P}/conversations/${target.conversationId}/${rule.folder}/${now.getUTCFullYear()}/${month}/${id}.${ext}`;
        }
    }
}

// ------------------------------------------------------------------ upload

function kindForMime(mime: string): MediaKind | null {
    return (Object.keys(MEDIA_RULES) as MediaKind[]).find((k) => mime in MEDIA_RULES[k].types) ?? null;
}

/** multer/busboy hands non-ASCII names over as latin1; recover UTF-8 and strip anything unsafe. */
function cleanOriginalName(name: string): string {
    let value = name || "file";
    const utf8 = Buffer.from(value, "latin1").toString("utf8");
    if (!utf8.includes("�")) {
        value = utf8;
    }
    return path.basename(value).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 200) || "file";
}

function decodeName(value: string | undefined): string {
    try {
        return value ? decodeURIComponent(value) : "";
    } catch {
        return "";
    }
}

/**
 * Validate a spooled upload (type allow-list, size, content sniffing), stream it to storage
 * under a fresh unique key, and remove the temp file. Nothing is written to the database here.
 */
export async function storeUpload(file: Express.Multer.File | undefined, target: UploadTarget, uploaderId: string): Promise<StoredUpload> {
    try {
        if (!file) {
            throw new AppError("No file uploaded");
        }
        const isAvatar = target.purpose !== "message";
        if (!file.size) {
            throw new AppError("The file is empty");
        }
        // The browser's type is a claim: the content must match it (or the type the extension implies)
        const sniffed = compatibleMimeTypes(await readHead(file.path, 512));
        const declared = (file.mimetype || "").toLowerCase();
        const byExtension = EXTENSION_MIME[path.extname(file.originalname || "").slice(1).toLowerCase()];
        const mimeType = [declared, byExtension].find((t) => !!t && sniffed.has(t) && (isAvatar ? t in AVATAR_RULE.types : !!kindForMime(t))) || "";
        const kind = mimeType ? kindForMime(mimeType) : null;
        const rule = isAvatar ? AVATAR_RULE : kind ? MEDIA_RULES[kind] : null;
        const ext = rule?.types[mimeType];
        if (!rule || !ext || !kind) {
            throw new AppError(isAvatar
                ? "Please choose a JPG, PNG, GIF or WebP image"
                : (declared && kindForMime(declared)) || byExtension
                    ? "The file's content does not match its type"
                    : "This file type isn't supported.", 415);
        }
        if (file.size > rule.maxBytes) {
            throw new AppError(`This file is too large. The limit is ${Math.round(rule.maxBytes / MB)} MB for this type.`, 413);
        }

        const originalName = cleanOriginalName(file.originalname);
        const key = buildKey(target, rule, ext);
        await storage.put({
            key,
            body: fs.createReadStream(file.path),
            contentType: mimeType,
            contentLength: file.size,
            metadata: { "uploader-id": uploaderId, "original-name": encodeURIComponent(originalName) },
            // Keys are never reused, so the object itself can be cached for good
            cacheControl: `${isAvatar ? "public" : "private"}, max-age=31536000, immutable`,
        });
        return {
            stored: { storageKey: key, storageProvider: storageConfig.provider, mimeType, originalName, size: file.size },
            kind,
        };
    } finally {
        if (file?.path) {
            await fs.promises.rm(file.path, { force: true }).catch(() => undefined);
        }
    }
}

/** Content type of end-to-end encrypted attachments: the server only ever holds ciphertext. */
export const ENCRYPTED_MIME = "application/octet-stream";
/**
 * Store an end-to-end encrypted chat attachment: opaque ciphertext the server can't inspect, so no
 * content sniffing. The client declares only the media kind (visible metadata, used for size limits
 * and folders); the real type, name and the key are inside the encrypted message.
 */
export async function storeEncryptedUpload(file: Express.Multer.File | undefined, conversationId: string, kindRaw: unknown, uploaderId: string): Promise<StoredUpload> {
    try {
        if (!file || !file.size) throw new AppError("No file uploaded");
        const kind = (Object.keys(MEDIA_RULES) as MediaKind[]).find((k) => k === kindRaw);
        if (!kind) throw new AppError("Unknown attachment kind");
        const rule = MEDIA_RULES[kind];
        if (file.size > rule.maxBytes + ENCRYPTION_OVERHEAD_BYTES) {
            throw new AppError(`This file is too large. The limit is ${Math.round(rule.maxBytes / MB)} MB for this type.`, 413);
        }
        const target: UploadTarget = { purpose: "message", conversationId };
        const key = buildKey(target, rule, "bin");
        await storage.put({
            key,
            body: fs.createReadStream(file.path),
            contentType: ENCRYPTED_MIME,
            contentLength: file.size,
            metadata: { "uploader-id": uploaderId, "original-name": "encrypted" },
            cacheControl: "private, max-age=31536000, immutable",
        });
        return { stored: { storageKey: key, storageProvider: storageConfig.provider, mimeType: ENCRYPTED_MIME, originalName: "encrypted", size: file.size }, kind };
    } finally {
        if (file?.path) await fs.promises.rm(file.path, { force: true }).catch(() => undefined);
    }
}

// ------------------------------------------------------------------ attach (verify a key a client sent back)

async function verifiedObject(key: string, uploaderId: string): Promise<IStoredFile> {
    const info = await storage.head(key);
    if (!info) {
        throw new NotFoundError("The uploaded file was not found, please upload it again");
    }
    if (info.metadata["uploader-id"] !== String(uploaderId)) {
        throw new ForbiddenError("You can only attach files you uploaded");
    }
    return {
        storageKey: key,
        storageProvider: storageConfig.provider,
        mimeType: info.contentType,
        originalName: decodeName(info.metadata["original-name"]),
        size: info.size,
    };
}

/** A chat attachment: must be in this conversation's folder and uploaded by this user. */
export async function attachMessageFile(key: unknown, conversationId: string, uploaderId: string): Promise<{ file: IStoredFile; type: MediaKind }> {
    const match = typeof key === "string" ? MESSAGE_KEY.exec(key) : null;
    if (!match || match[1] !== String(conversationId)) {
        throw new ForbiddenError("This file does not belong to this conversation");
    }
    return { file: await verifiedObject(match[0], uploaderId), type: FOLDER_KIND[match[2]] };
}

/** A group photo uploaded for this group by this user. */
export async function attachGroupAvatar(key: unknown, groupId: string, uploaderId: string): Promise<IStoredFile> {
    const match = typeof key === "string" ? AVATAR_KEY.exec(key) : null;
    if (!match || match[1] !== "groups" || match[2] !== String(groupId)) {
        throw new ForbiddenError("This photo does not belong to this group");
    }
    return verifiedObject(match[0], uploaderId);
}

// ------------------------------------------------------------------ links

/**
 * Pre-signed S3 URL for a private chat attachment. The signing time is aligned to a window, so
 * the same file gets the same URL for a while (browser cache hits) and every URL handed out
 * stays valid for at least half the TTL.
 */
export async function signedMediaUrl(key: string, nowMs = Date.now(), downloadName?: string): Promise<string> {
    const ttl = Math.max(120, storageConfig.s3UrlTtlSeconds);
    const window = Math.floor(ttl / 2);
    const signingDate = new Date(Math.floor(nowMs / 1000 / window) * window * 1000);
    return storage.signedGetUrl(key, {
        expiresInSeconds: ttl,
        signingDate,
        contentDisposition: downloadName === undefined ? undefined : attachmentDisposition(downloadName),
    });
}

/** `attachment` with an ASCII fallback name plus the exact UTF-8 name (RFC 6266 / 5987). */
function attachmentDisposition(name: string): string {
    const clean = name.replace(/[\u0000-\u001f\u007f"\\/]/g, "_").trim() || "file";
    const ascii = clean.replace(/[^\x20-\x7e]/g, "_");
    const encoded = encodeURIComponent(clean).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/** URL fields a client renders for a message (pre-signed for stored files, as-is for legacy/call links). */
export async function messageMedia(m: { file?: IStoredFile | null; fileUrl?: string; thumbnailUrl?: string }) {
    if (m.file?.storageKey && m.file.mimeType === ENCRYPTED_MIME) {
        // Ciphertext: one signed link the client downloads and decrypts; no name or inline rendering
        const url = await signedMediaUrl(m.file.storageKey);
        return { fileUrl: url, thumbnailUrl: "", downloadUrl: url, fileSize: m.file.size, encrypted: true };
    }
    if (m.file?.storageKey) {
        const key = m.file.storageKey;
        const name = m.file.originalName || key.split("/").pop() || "file";
        // Documents / archives are only ever downloaded, never opened inline from storage
        const downloadOnly = MESSAGE_KEY.exec(key)?.[2] === "files";
        const [url, downloadUrl] = await Promise.all([
            downloadOnly ? Promise.resolve("") : signedMediaUrl(key),
            signedMediaUrl(key, Date.now(), name),
        ]);
        const inline = url || downloadUrl;
        return { fileUrl: inline, thumbnailUrl: downloadOnly ? "" : inline, downloadUrl, fileName: m.file.originalName, fileSize: m.file.size, mimeType: m.file.mimeType };
    }
    // Legacy on-disk files: only a short-lived signed link, and only to whoever is reading this
    // message (callers return messages after the conversation / membership check)
    const fileUrl = signLegacyUrl(m.fileUrl || "") ?? (m.fileUrl || "");
    const thumbnailUrl = m.thumbnailUrl ? (signLegacyUrl(m.thumbnailUrl) ?? m.thumbnailUrl) : fileUrl;
    return { fileUrl, thumbnailUrl };
}

// ------------------------------------------------------------------ cleanup

/** Delete a stored avatar/group photo (no other document references these). */
export async function releaseFile(file: IStoredFile | null | undefined): Promise<void> {
    if (file?.storageKey && isManagedKey(file.storageKey)) {
        await storage.deleteQuietly(file.storageKey);
    }
}

/** Delete message attachments that no visible message references any more (forwards share objects). */
export async function releaseMessageFiles(keys: (string | undefined | null)[]): Promise<void> {
    for (const key of new Set(keys.filter((k): k is string => !!k && isManagedKey(k)))) {
        const stillUsed = await Message.exists({ "file.storageKey": key, isDeleted: { $ne: true } });
        if (!stillUsed) {
            await storage.deleteQuietly(key);
        }
    }
}
