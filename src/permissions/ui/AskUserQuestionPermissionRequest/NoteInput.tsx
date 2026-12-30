import { isAbsolute } from 'path';
import React, { useLayoutEffect, useRef, useState } from 'react';
import { getExternalEditor } from 'src/shared/editor.js';
import { useRegisterOverlay } from 'src/terminal/contexts/overlayContext.js';
import { asImageFilePath, getImageFromClipboard, type ImageWithDimensions, tryReadImageFromPath } from 'src/terminal/image/imagePaste.js';
import { useInput } from 'src/terminal/ink.js';
import { isDroppedPathList, splitPastedPaths } from 'src/terminal/input/dragDropPaths.js';
import { editPromptInEditor } from 'src/terminal/input/promptEditor.js';
import { useKeybinding } from 'src/terminal/keybindings/useKeybinding.js';
import TextInput from 'src/terminal/text-input/TextInput.js';

/**
 * Takes an image still being read and returns what stands for it in the note:
 * `[Image #N]`, after `gap`. If no image is found, that goes back to `typed`,
 * the path it was dropped as.
 */
export type AttachNoteImage = (image: PastedImage, typed: string, gap: string) => string;
type PastedImage = Promise<(ImageWithDimensions & {
  path?: string;
}) | null>;
type Props = {
  value: string;
  placeholder: string;
  columns: number;
  onChange: (value: string) => void;
  /** Enter or Esc: what was typed is already saved. */
  onClose: () => void;
  onAttachImage: AttachNoteImage;
};
const WORD_BEFORE_RE = /\S$/;
const SPACE_AFTER_RE = /\s$/;
function sharedStart(a: string, b: string): number {
  let length = 0;
  while (length < a.length && a[length] === b[length]) length++;
  return length;
}
function isDroppedImage(path: string): boolean {
  const file = asImageFilePath(path);
  return file !== null && isAbsolute(file);
}

/**
 * The input an option's note is typed in. An image pasted here is in the text
 * at once as `[Image #N]`, as in the prompt, and is read behind it: the note
 * can be closed, or the question answered, before that is done.
 */
export function NoteInput({
  value,
  placeholder,
  columns,
  onChange,
  onClose,
  onAttachImage
}: Props): React.ReactNode {
  const [cursorOffset, setCursorOffset] = useState(value.length);
  const written = useRef(value);
  const write = (text: string) => {
    written.current = text;
    onChange(text);
  };
  // Text this input did not write is a marker gone back to what was typed. The
  // cursor stays where it was, or after what took the place of the marker.
  useLayoutEffect(() => {
    const before = written.current;
    if (value === before) return;
    written.current = value;
    const start = sharedStart(before, value);
    setCursorOffset(offset => offset > start ? Math.max(start, offset + value.length - before.length) : offset);
  }, [value]);
  // While a note is typed, Esc belongs to it: it would cancel the whole turn.
  useRegisterOverlay('option-note');
  const gap = WORD_BEFORE_RE.test(value.slice(0, cursorOffset)) ? ' ' : '';

  // A dropped file is typed by the terminal as its path.
  const swapDroppedImages = (input: string): string => {
    const paths = splitPastedPaths(input).map(path => path.trim()).filter(Boolean);
    if (!isDroppedPathList(paths) || !paths.some(isDroppedImage)) return input;
    const swapped = paths.map((path, i) => isDroppedImage(path) ? onAttachImage(tryReadImageFromPath(path), path, i === 0 ? gap : '') : path);
    return swapped.join(' ') + (SPACE_AFTER_RE.test(input) ? ' ' : '');
  };
  const pasteFromClipboard = () => {
    const pasted = onAttachImage(getImageFromClipboard(), '', gap);
    write(value.slice(0, cursorOffset) + pasted + value.slice(cursorOffset));
    setCursorOffset(cursorOffset + pasted.length);
  };
  useKeybinding('chat:imagePaste', pasteFromClipboard, {
    context: 'Chat'
  });
  // cmd+v with only an image on the clipboard: the terminal pastes nothing.
  useInput((input, _key, event) => {
    if (input === '' && event.keypress.isPasted) pasteFromClipboard();
  });
  useKeybinding('chat:externalEditor', async () => {
    const {
      content
    } = await editPromptInEditor(value);
    if (content === null || content === value) return;
    write(content);
    setCursorOffset(content.length);
  }, {
    context: 'Chat',
    isActive: getExternalEditor() !== undefined
  });
  return <TextInput value={value} onChange={write} placeholder={placeholder} columns={columns} cursorOffset={cursorOffset} onChangeCursorOffset={setCursorOffset} inputFilter={swapDroppedImages} onSubmit={onClose} onExit={onClose} focus={true} showCursor={true} disableEscapeDoublePress={true} />;
}
