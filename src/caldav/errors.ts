/**
 * CalDAV 相關的錯誤型別。
 *
 * 單獨放在這裡，是為了讓 `url.ts` 與 `client.ts` 都能用，又不會互相 import 造成循環。
 * 每個型別都帶 `code`：RPC 與 UI 只依賴代碼，不依賴訊息文字，翻譯才不會漏。
 */
import { message } from "../client/text.js";

export type CalDavErrorCode =
  | "auth"
  | "not-found"
  | "precondition"
  | "timeout"
  | "unsafe-url"
  | "server"
  | "network"
  | "aborted";

/** 401/403：帳號或 App 專用密碼不對。 */
export class CalDavAuthError extends Error {
  readonly code: CalDavErrorCode = "auth";
  constructor(text = message("caldav.auth")) {
    super(text);
    this.name = "CalDavAuthError";
  }
}

/** 其他可預期的失敗（網路、權限、找不到日曆）。 */
export class CalDavError extends Error {
  readonly code: CalDavErrorCode;
  constructor(
    text: string,
    code: CalDavErrorCode = "server"
  ) {
    super(text);
    this.name = "CalDavError";
    this.code = code;
  }
}

/**
 * 位址不在允許範圍內（非 HTTPS、非 Apple 網域、含 userinfo…）。
 *
 * 這一類錯誤永遠不重試，也不會帶著 Authorization 出去：它代表「有人想把憑證
 * 送去別的地方」，重試只會多送幾次。
 */
export class CalDavUrlError extends CalDavError {
  constructor(text = message("caldav.unsafeUrl")) {
    super(text, "unsafe-url");
    this.name = "CalDavUrlError";
  }
}

/**
 * ETag 前置條件失敗（HTTP 412）。
 *
 * 關鍵語義：目標**沒有**被刪掉或蓋掉，是「別人先改了」。呼叫端必須保留對照表、
 * 留到下一輪重新讀遠端，絕對不能當成成功。
 */
export class CalDavPreconditionError extends CalDavError {
  constructor(text = message("caldav.etagConflict")) {
    super(text, "precondition");
    this.name = "CalDavPreconditionError";
  }
}

/** 逾時。與網路錯誤分開，讓使用者知道是「等太久」而不是「連不上」。 */
export class CalDavTimeoutError extends CalDavError {
  constructor(text = message("caldav.timeout")) {
    super(text, "timeout");
    this.name = "CalDavTimeoutError";
  }
}
