import React, { useEffect, useRef } from 'react';
import stripAnsi from 'strip-ansi';
import { getImageFromClipboard } from 'src/terminal/image/imagePaste.js';
import { useKeybinding } from 'src/terminal/keybindings/useKeybinding.js';
import TextInput, { type Props as TextInputProps } from 'src/terminal/text-input/TextInput.js';

type PastedImage = Parameters<NonNullable<TextInputProps['onImagePaste']>>;

/** Keeps a pasted image and returns the `[Image #N]` that names it in the note. */
export type AttachNoteImage = (...image: PastedImage) => string;
type Props = Omit<TextInputProps, 'focus' | 'showCursor' | 'onPaste' | 'onImagePaste'> & {
  onAttachImage: AttachNoteImage;
};
const WORD_BEFORE_RE = /\S$/;
const CARRIAGE_RETURN_RE = /\r/g;

/**
 * The input an option's note is typed in. An image pasted here stays in the
 * text as `[Image #N]`, as it does in the prompt.
 */
export function NoteInput({
  onAttachImage,
  ...props
}: Props): React.ReactNode {
  // An image lands once its file or the clipboard was read, and several dropped
  // together land in one loop: insert into the text as it is by then.
  const latest = useRef(props);
  latest.current = props;
  const isMounted = useRef(true);
  useEffect(() => () => {
    isMounted.current = false;
  }, []);
  const insert = (text: string) => {
    const {
      value,
      cursorOffset,
      onChange,
      onChangeCursorOffset
    } = latest.current;
    const newValue = value.slice(0, cursorOffset) + text + value.slice(cursorOffset);
    const newOffset = cursorOffset + text.length;
    latest.current = {
      ...latest.current,
      value: newValue,
      cursorOffset: newOffset
    };
    onChange(newValue);
    onChangeCursorOffset(newOffset);
  };
  const attachImage = (...image: PastedImage) => {
    const {
      value,
      cursorOffset
    } = latest.current;
    const gap = WORD_BEFORE_RE.test(value.slice(0, cursorOffset)) ? ' ' : '';
    insert(gap + onAttachImage(...image));
  };
  useKeybinding('chat:imagePaste', async () => {
    const image = await getImageFromClipboard();
    if (image && isMounted.current) {
      attachImage(image.base64, image.mediaType, undefined, image.dimensions);
    }
  }, {
    context: 'Chat'
  });
  return <TextInput {...props} focus={true} showCursor={true} onImagePaste={attachImage} onPaste={text => insert(stripAnsi(text).replace(CARRIAGE_RETURN_RE, '\n'))} />;
}
