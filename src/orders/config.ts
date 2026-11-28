import { resolve } from "path";

export interface OrdersConfig {
  log_path: string;
  state_path: string;
  owner_name: string;
  owner_tag: string;
  stall_hours: number;
  guard_command?: string;
  input_usd_per_million?: number;
  output_usd_per_million?: number;
}

export function parseOrdersConfig(raw: unknown, root: string): OrdersConfig | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("orders must be a mapping");
  }
  const fields = raw as Record<string, unknown>;
  if (fields.enabled === false) return undefined;
  if (fields.enabled !== undefined && fields.enabled !== true) {
    throw new Error("orders.enabled must be a boolean");
  }
  function string(field: string, defaultValue?: string): string {
    const value = fields[field] ?? defaultValue;
    if (typeof value !== "string" || !value.trim() || /[\r\n]/.test(value)) {
      throw new Error(`orders.${field} must be a non-empty single line`);
    }
    return value.trim();
  }
  function number(field: string, minimum: number): number | undefined {
    const value = fields[field];
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value < minimum) {
      throw new Error(`orders.${field} must be a finite number at least ${minimum}`);
    }
    return value;
  }

  const log_path = resolve(root, string("log_path"));
  const state_path = resolve(root, string("state_path"));
  // Compared without case: macOS and Windows open `orders-status.md` and `ORDERS-STATUS.md` as one file.
  const distinct = [log_path, state_path, resolve(root, "ORDERS-STATUS.md")].map((path) => path.toLowerCase());
  if (new Set(distinct).size !== 3) {
    throw new Error("The orders log, state and report must have different paths");
  }
  const stall_hours = number("stall_hours", 0) ?? 72;
  if (stall_hours === 0) throw new Error("orders.stall_hours must be positive");
  return {
    log_path,
    state_path,
    owner_name: string("owner_name", "the owner"),
    owner_tag: string("owner_tag", "[owner-words]"),
    stall_hours,
    guard_command: fields.guard_command === undefined ? undefined : string("guard_command"),
    input_usd_per_million: number("input_usd_per_million", 0),
    output_usd_per_million: number("output_usd_per_million", 0),
  };
}
