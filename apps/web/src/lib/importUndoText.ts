import type { UndoPreviewResponse } from "@meridian/shared";
import { shortDate } from "./format.js";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const it = (n: number) => (n === 1 ? "it" : "them");

/** The first names of a list, and how many more there are. */
export function nameList(names: readonly string[], shown = 5): string {
  const first = names.slice(0, shown);
  const rest = names.length - first.length;
  if (rest > 0) return `${first.join(", ")} and ${rest} more`;
  return first.length < 2 ? first.join("") : `${first.slice(0, -1).join(", ")} and ${first[first.length - 1]!}`;
}

/** What undoing an import will take back, and what it will not, one sentence each (improvements, import lane). */
export function undoPreviewLines(p: UndoPreviewResponse): { takesBack: string[]; stays: string[] } {
  const takesBack: string[] = [];
  const stays: string[] = [];

  const added = [p.ledgerRemoved > 0 ? plural(p.ledgerRemoved, "register row") : null, p.tradesRemoved > 0 ? plural(p.tradesRemoved, "investment transaction") : null].filter((x) => x !== null);
  if (added.length > 0) {
    const total = p.ledgerRemoved + p.tradesRemoved;
    const byHand = p.workedOn === 0 ? "" : total === 1 ? " You worked on it by hand; that work goes with it." : ` You worked on ${p.workedOn} of them by hand; that work goes with ${it(p.workedOn)}.`;
    takesBack.push(`Deletes the ${added.join(" and ")} this import added.${byHand}`);
  }
  if (p.rowsRestored > 0) takesBack.push(`Puts ${plural(p.rowsRestored, "row")} it changed back as ${p.rowsRestored === 1 ? "it was" : "they were"}.`);
  if (p.categoriesRestored > 0) takesBack.push(`Gives ${plural(p.categoriesRestored, "row")} the category or transfer mark ${p.categoriesRestored === 1 ? "it" : "they"} had.`);
  if (p.splitsRestored > 0) takesBack.push(`Brings back the split lines of ${plural(p.splitsRestored, "row")}.`);
  if (p.picksRestored > 0) takesBack.push(`Brings back the lots you picked for ${plural(p.picksRestored, "sale")}.`);
  const day = p.day ? ` of ${shortDate(p.day)}` : "";
  if (p.positionsRestored || p.balanceRestored) takesBack.push(`Puts the ${[p.positionsRestored ? "positions" : null, p.balanceRestored ? "balance" : null].filter(Boolean).join(" and ")}${day} back as before.`);
  if (p.created.securities.length > 0) takesBack.push(`Deletes the ${p.created.securities.length === 1 ? "security" : "securities"} it created, with the prices: ${nameList(p.created.securities)}.`);
  if (p.created.payees.length > 0) takesBack.push(`Deletes the ${p.created.payees.length === 1 ? "payee" : "payees"} it created: ${nameList(p.created.payees)}.`);
  if (p.created.tags.length > 0) takesBack.push(`Deletes the ${p.created.tags.length === 1 ? "tag" : "tags"} it created: ${nameList(p.created.tags)}.`);
  if (p.created.categories.length > 0) takesBack.push(`Deletes the ${p.created.categories.length === 1 ? "category" : "categories"} it created: ${nameList(p.created.categories)}.`);
  if (p.created.groups.length > 0) takesBack.push(`Deletes the category ${p.created.groups.length === 1 ? "group" : "groups"} it created: ${nameList(p.created.groups)}.`);
  if (p.created.accounts.length > 0) takesBack.push(`Deletes the ${p.created.accounts.length === 1 ? "account" : "accounts"} it created: ${nameList(p.created.accounts)}.`);
  if (p.created.identifiers > 0) takesBack.push(`Forgets ${plural(p.created.identifiers, "other name or number", "other names and numbers")} it learned for securities.`);
  if (p.forgotten > 0) takesBack.push(`Forgets the bank ids of ${plural(p.forgotten, "row")} it found already in the register.`);
  if (takesBack.length === 0) takesBack.push("Nothing this import did is left to take back.");

  if (p.rowsChangedSince > 0) stays.push(`${plural(p.rowsChangedSince, "row")} it changed ${p.rowsChangedSince === 1 ? "was" : "were"} changed again since, by you or the bank feed, and ${p.rowsChangedSince === 1 ? "stays" : "stay"} as now.`);
  if (p.rowsLeftToLater > 0) stays.push(`${plural(p.rowsLeftToLater, "row")} it changed ${p.rowsLeftToLater === 1 ? "was" : "were"} changed again by a later import. Undo that one too to get the older values back.`);
  if (p.splitsLost > 0) stays.push(`${plural(p.splitsLost, "row")} ${p.splitsLost === 1 ? "ends" : "end"} up without split lines, because ${p.splitsLost === 1 ? "it was" : "they were"} changed since the import.`);
  if (p.picksLost > 0) stays.push(`The lots you picked for ${plural(p.picksLost, "sale")} do not hold any more; those sales use the account's own lot method.`);
  if (p.balanceKept) stays.push(`The balance${day} was changed since and stays.`);
  const kept = (reason: "in_use" | "edited") => p.created.kept.filter((k) => k.reason === reason).map((k) => `${k.name} (${k.kind})`);
  const used = kept("in_use");
  const edited = kept("edited");
  if (used.length > 0) stays.push(`Created by this import and used elsewhere now, so kept: ${nameList(used)}.`);
  if (edited.length > 0) stays.push(`Created by this import and edited by you since, so kept: ${nameList(edited)}.`);
  if (p.laterImports > 0 && p.ledgerRemoved + p.tradesRemoved > 0) stays.push(`A deleted row does not come back because a later file listed it too. If ${p.laterImports === 1 ? "the later import" : `one of the ${p.laterImports} later imports`} into this account did, import that file again.`);
  if (p.old) stays.push("This import is from before Meridian kept what an import changes: securities and payees it created stay, and split lines and picked lots it dropped do not come back.");
  return { takesBack, stays };
}
