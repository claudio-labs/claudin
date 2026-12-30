import { isAbsolute } from 'path';
import React, { useState } from 'react';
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
  // While a note is typed, Esc belongs to it: it would cancel the whole turn.
  useRegisterOverlay('option-note');
  const gap = WORD_BEFORE_RE.test(value.slice(0, cursorOffset)) ? ' ' : '';
  const attach = (image: PastedImage, typed: string, gapBefore = gap): string => {
    const pasted = onAttachImage(image, typed, gapBefore);
    void image.then(found => {
      // The cursor stays after what took the place of the marker.
      if (!found) setCursorOffset(offset => Math.max(0, offset + typed.length - pasted.length));
    });
    return pasted;
  };

  // A dropped file is typed by the terminal as its path.
  const swapDroppedImages = (input: string): string => {
    const paths = splitPastedPaths(input).map(path => path.trim()).filter(Boolean);
    if (!isDroppedPathList(paths) || !paths.some(isDroppedImage)) return input;
    return paths.map((path, i) => isDroppedImage(path) ? attach(tryReadImageFromPath(path), path, i === 0 ? gap : '') : path).join(' ');
  };
  const pasteFromClipboard = () => {
    const pasted = attach(getImageFromClipboard(), '');
    onChange(value.slice(0, cursorOffset) + pasted + value.slice(cursorOffset));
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
    onChange(content);
    setCursorOffset(content.length);
  }, {
    context: 'Chat',
    isActive: getExternalEditor() !== undefined
  });
  return <TextInput value={value} onChange={onChange} placeholder={placeholder} columns={columns} cursorOffset={cursorOffset} onChangeCursorOffset={setCursorOffset} inputFilter={swapDroppedImages} onSubmit={onClose} onExit={onClose} focus={true} showCursor={true} disableEscapeDoublePress={true} />;
}
