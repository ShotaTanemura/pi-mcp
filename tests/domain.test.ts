import { expect, test } from "bun:test";

import { type PendingDialog, validateDialogResponse } from "../src/domain.js";

const select: PendingDialog = {
  interactionId: "ui-1",
  method: "select",
  title: "Allow?",
  options: ["Allow", "Block"],
};

const confirm: PendingDialog = {
  interactionId: "ui-2",
  method: "confirm",
  title: "Clear?",
};

const input: PendingDialog = {
  interactionId: "ui-3",
  method: "input",
  title: "Value?",
};

const editor: PendingDialog = {
  interactionId: "ui-4",
  method: "editor",
  title: "Edit?",
};

test("dialog responses must carry exactly one known key", () => {
  expect(validateDialogResponse(select, {})).toContain("exactly one");
  expect(
    validateDialogResponse(select, { value: "Allow", cancelled: true }),
  ).toContain("exactly one");
  expect(
    validateDialogResponse(select, { value: "Allow", confirmed: false }),
  ).toContain("exactly one");
  expect(
    validateDialogResponse(select, { value: "Allow", extra: 1 }),
  ).toContain("exactly one");
  expect(validateDialogResponse(select, null)).toContain("object");
  expect(validateDialogResponse(select, [])).toContain("object");
});

test("dialog response validation checks the dialog method and value", () => {
  expect(validateDialogResponse(select, { value: "Allow" })).toBeNull();
  expect(validateDialogResponse(select, { value: "Deny" })).toContain(
    "offered options",
  );
  expect(validateDialogResponse(select, { value: 42 })).toContain("string");
  expect(validateDialogResponse(select, { confirmed: true })).toContain(
    "confirm dialogs",
  );
  expect(validateDialogResponse(select, { cancelled: true })).toBeNull();
  expect(validateDialogResponse(select, { cancelled: false })).toContain(
    "cancelled must be true",
  );

  expect(validateDialogResponse(confirm, { confirmed: true })).toBeNull();
  expect(validateDialogResponse(confirm, { confirmed: "yes" })).toContain(
    "boolean",
  );
  expect(validateDialogResponse(confirm, { value: "yes" })).toContain(
    "confirmed",
  );

  expect(validateDialogResponse(input, { value: "hello" })).toBeNull();
  expect(validateDialogResponse(input, { confirmed: true })).toContain(
    "confirm dialogs",
  );

  expect(validateDialogResponse(editor, { value: "text" })).toBeNull();
  expect(validateDialogResponse(editor, { value: 42 })).toContain("string");
});
