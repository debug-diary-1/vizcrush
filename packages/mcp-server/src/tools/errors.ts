/**
 * The MCP failure contract. A tool that cannot honour its preconditions throws
 * a `ToolError`; `registerTool` turns it into an `isError: true` response whose
 * body is `{ error: { code, message, hint? } }`. A successful response with
 * `total_count: 0` therefore always means "the query ran and matched nothing" — never
 * "the query could not run". Schema failures and unknown tool names never
 * reach a handler: the SDK rejects them first, and `codeSdkToolFailures` gives
 * those the same body (`ERR_INVALID_INPUT`, `ERR_UNKNOWN_TOOL`).
 */
export type ToolErrorCode =
  | "ERR_INVALID_INPUT"
  | "ERR_UNKNOWN_TOOL"
  | "ERR_EMPTY_INPUT"
  | "ERR_LENGTH_MISMATCH"
  | "ERR_UNSORTED_X"
  | "ERR_INDEX_NOT_FOUND"
  | "ERR_INDEX_TOO_LARGE"
  | "ERR_FILE_NOT_FOUND"
  | "ERR_FILE_ACCESS_DENIED"
  | "ERR_FILE_TOO_LARGE"
  | "ERR_FILE_UNREADABLE"
  | "ERR_FILE_EMPTY"
  | "ERR_DELIMITER_MISMATCH"
  | "ERR_COLUMN_NOT_FOUND"
  | "ERR_INTERNAL";

export class ToolError extends Error {
  constructor(
    readonly code: ToolErrorCode,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = "ToolError";
  }
}

export interface ToolErrorPayload {
  error: { code: ToolErrorCode; message: string; hint?: string };
}

export function toToolErrorPayload(error: unknown): ToolErrorPayload {
  if (error instanceof ToolError) {
    return {
      error: {
        code: error.code,
        message: error.message,
        ...(error.hint ? { hint: error.hint } : {}),
      },
    };
  }
  return {
    error: {
      code: "ERR_INTERNAL",
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

/** Rejects coordinate arrays that are empty or differ in length. */
export function assertPairedColumns(columns: Record<string, ArrayLike<number>>): void {
  const entries = Object.entries(columns);
  const [firstName, first] = entries[0];
  if (first.length === 0) {
    throw new ToolError("ERR_EMPTY_INPUT", `'${firstName}' is empty.`);
  }
  for (const [name, column] of entries) {
    if (column.length !== first.length) {
      throw new ToolError(
        "ERR_LENGTH_MISMATCH",
        `'${name}' has ${column.length} values but '${firstName}' has ${first.length}.`,
        "Every coordinate array must describe the same points, one value per point.",
      );
    }
  }
}

/**
 * Time-series downsamplers bucket by position and assume x never decreases;
 * unsorted input yields plausible-looking but wrong buckets, so it is rejected.
 * Repeated x values are allowed.
 */
export function assertNonDecreasingX(x: ArrayLike<number>): void {
  for (let i = 1; i < x.length; i++) {
    if (x[i] < x[i - 1]) {
      throw new ToolError(
        "ERR_UNSORTED_X",
        `x decreases at index ${i} (${x[i - 1]} → ${x[i]}).`,
        "Reorder the points by x, keeping each y paired with its x, then retry. " +
          "For unordered scatter data use vizcrush_bin2d instead.",
      );
    }
  }
}
