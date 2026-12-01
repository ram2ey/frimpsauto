import { UserError } from "@/lib/errors";

export function money(cents: number) {
  return new Intl.NumberFormat("en-GH", { style: "currency", currency: "GHS" }).format(cents / 100);
}

export function date(value: Date | string | null | undefined) {
  return value ? new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(new Date(value)) : "—";
}

export function amountFromForm(value: FormDataEntryValue | null) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || !/^\d+(\.\d{1,2})?$/.test(String(value))) {
    throw new UserError("Enter a valid amount with up to two decimal places.");
  }
  const cents = Math.round(number * 100);
  if (!Number.isSafeInteger(cents)) throw new UserError("Amount is too large.");
  return cents;
}

export function positiveInt(value: FormDataEntryValue | null, label: string) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new UserError(`${label} must be a positive whole number.`);
  return number;
}

export function text(value: FormDataEntryValue | null, label: string, max = 500) {
  const result = String(value ?? "").trim();
  if (!result || result.length > max) throw new UserError(`${label} is required (maximum ${max} characters).`);
  return result;
}

/** "#00087" */
export const jobRef = (number: number) => `#${String(number).padStart(5, "0")}`;

/** "1 issue" / "3 issues" */
export const plural = (count: number, word: string, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;
