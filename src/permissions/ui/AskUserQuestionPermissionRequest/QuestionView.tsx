import { c as _c } from "react-compiler-runtime";
import figures from 'figures';
import React, { useRef, useState } from 'react';
import { Box, Text, useInput } from 'src/terminal/ink.js';
import { type AppState, useAppState } from 'src/terminal/state/AppState.js';
import type { Question, QuestionOption } from 'src/tools/AskUserQuestionTool/AskUserQuestionTool.js';
import type { PastedContent } from 'src/platform/config/config.js';
import { getExternalEditor } from 'src/shared/editor.js';
import { toIDEDisplayName } from 'src/platform/ide/ide.js';
import type { ImageDimensions } from 'src/terminal/image/imageResizer.js';
import { editPromptInEditor } from 'src/terminal/input/promptEditor.js';
import { useTerminalSize } from 'src/terminal/hooks/useTerminalSize.js';
import { stringWidth } from 'src/terminal/ink/stringWidth.js';
import { useKeybinding } from 'src/terminal/keybindings/useKeybinding.js';
import { type OptionWithDescription, Select, SelectMulti } from 'src/terminal/custom-select/index.js';
import { Divider } from 'src/terminal/design-system/Divider.js';
import { FilePathLink } from 'src/terminal/FilePathLink.js';
import { PermissionRequestTitle } from 'src/permissions/ui/PermissionRequestTitle.js';
import { normalizeNote, type OptionNotes } from 'src/tools/AskUserQuestionTool/optionNotes.js';
import { type AttachNoteImage, NoteInput } from 'src/permissions/ui/AskUserQuestionPermissionRequest/NoteInput.js';
import { PreviewQuestionView } from 'src/permissions/ui/AskUserQuestionPermissionRequest/PreviewQuestionView.js';
import { QuestionNavigationBar } from 'src/permissions/ui/AskUserQuestionPermissionRequest/QuestionNavigationBar.js';
import type { QuestionState } from 'src/permissions/ui/AskUserQuestionPermissionRequest/use-multiple-choice-state.js';
type Props = {
  question: Question;
  questions: Question[];
  currentQuestionIndex: number;
  answers: Record<string, string>;
  questionStates: Record<string, QuestionState>;
  hideSubmitTab?: boolean;
  planFilePath?: string;
  pastedContents?: Record<number, PastedContent>;
  minContentHeight?: number;
  minContentWidth?: number;
  onUpdateQuestionState: (questionText: string, updates: Partial<QuestionState>, isMultiSelect: boolean) => void;
  onAnswer: (questionText: string, label: string | string[], textInput?: string, shouldAdvance?: boolean) => void;
  onTextInputFocus: (isInInput: boolean) => void;
  onCancel: () => void;
  onSubmit: () => void;
  onTabPrev?: () => void;
  onTabNext?: () => void;
  onRespondToClaude: () => void;
  onFinishPlanInterview: () => void;
  onImagePaste?: (base64Image: string, mediaType?: string, filename?: string, dimensions?: ImageDimensions, sourcePath?: string) => void;
  onRemoveImage?: (id: number) => void;
  onAttachNoteImage: AttachNoteImage;
};
export function QuestionView(t0: Props) {
  const $ = _c(128);
  const {
    question,
    questions,
    currentQuestionIndex,
    answers,
    questionStates,
    hideSubmitTab: t1,
    planFilePath,
    minContentHeight,
    minContentWidth,
    onUpdateQuestionState,
    onAnswer,
    onTextInputFocus,
    onCancel,
    onSubmit,
    onTabPrev,
    onTabNext,
    onRespondToClaude,
    onFinishPlanInterview,
    onImagePaste,
    pastedContents,
    onRemoveImage,
    onAttachNoteImage
  } = t0;
  const hideSubmitTab = t1 === undefined ? false : t1;
  const isInPlanMode = useAppState(_temp) === "plan";
  const [isFooterFocused, setIsFooterFocused] = useState(false);
  const [footerIndex, setFooterIndex] = useState(0);
  const [isOtherFocused, setIsOtherFocused] = useState(false);
  // SelectMulti reports the selection in the same tick as the Other keystroke,
  // before questionStates re-renders, so the answer reads the text from here.
  const otherTextRef = useRef<Record<string, string>>({});
  // The option the Select has focused, and the one whose note is being edited.
  const [focusedValue, setFocusedValue] = useState<string | undefined>(undefined);
  const [noteTarget, setNoteTarget] = useState<string | null>(null);
  const [noteCursorOffset, setNoteCursorOffset] = useState(0);
  const {
    columns
  } = useTerminalSize();
  let t2;
  if ($[0] === Symbol.for("react.memo_cache_sentinel")) {
    const editor = getExternalEditor();
    t2 = editor ? toIDEDisplayName(editor) : null;
    $[0] = t2;
  } else {
    t2 = $[0];
  }
  const editorName = t2;
  let t3;
  if ($[1] !== onTextInputFocus) {
    t3 = (value: string) => {
      const isOther = value === "__other__";
      setFocusedValue(value);
      setIsOtherFocused(isOther);
      onTextInputFocus(isOther);
    };
    $[1] = onTextInputFocus;
    $[2] = t3;
  } else {
    t3 = $[2];
  }
  const handleFocus = t3;
  let t4;
  if ($[3] === Symbol.for("react.memo_cache_sentinel")) {
    t4 = () => {
      setFooterIndex(0);
      setIsFooterFocused(true);
    };
    $[3] = t4;
  } else {
    t4 = $[3];
  }
  const handleDownFromLastItem = t4;
  let t5;
  if ($[4] === Symbol.for("react.memo_cache_sentinel")) {
    t5 = () => {
      setIsFooterFocused(false);
    };
    $[4] = t5;
  } else {
    t5 = $[4];
  }
  const handleUpFromFooter = t5;

  useInput(
    (input, key, event) => {
      if (!isFooterFocused) {
        return;
      }

      if (key.upArrow || (key.ctrl && input === 'p')) {
        event.stopImmediatePropagation();
        if (footerIndex === 0) {
          handleUpFromFooter();
        } else {
          setFooterIndex(0);
        }
        return;
      }

      if (key.downArrow || (key.ctrl && input === 'n')) {
        event.stopImmediatePropagation();
        if (isInPlanMode && footerIndex === 0) {
          setFooterIndex(1);
        }
        return;
      }

      if (key.return) {
        event.stopImmediatePropagation();
        if (footerIndex === 0) {
          onRespondToClaude();
        } else {
          onFinishPlanInterview();
        }
        return;
      }

      if (key.escape) {
        event.stopImmediatePropagation();
        onCancel();
      }
    },
    { isActive: isFooterFocused },
  );

  const hasAnyPreview = !question.multiSelect && question.options.some(_temp3);
  const notes = questionStates[question.question]?.notes;
  const closeNote = () => {
    setNoteTarget(null);
    onTextInputFocus(false);
  };

  // n notes the focused option. The Other row is excluded: n types there, and
  // its focus also stands for the submit button below it.
  useInput(
    (input, key, event) => {
      if (noteTarget !== null) {
        if (key.escape) {
          event.stopImmediatePropagation();
          closeNote();
        }
        return;
      }
      if (input === 'n' && !key.ctrl && !key.meta && focusedValue !== undefined && focusedValue !== '__other__') {
        event.stopImmediatePropagation();
        setNoteTarget(focusedValue);
        setNoteCursorOffset((notes?.[focusedValue] ?? '').length);
        onTextInputFocus(true);
      }
    },
    { isActive: !isFooterFocused && !hasAnyPreview },
  );

  useKeybinding('chat:externalEditor', async () => {
    if (noteTarget === null) return;
    const currentValue = notes?.[noteTarget] ?? '';
    const result = await editPromptInEditor(currentValue);
    if (result.content !== null && result.content !== currentValue) {
      onUpdateQuestionState(question.question, {
        notes: { ...notes, [noteTarget]: result.content }
      }, question.multiSelect ?? false);
    }
  }, {
    context: 'Chat',
    isActive: noteTarget !== null && editorName !== null
  });

  let handleOpenEditor;
  let questionText: string;
  let t7;
  if ($[12] !== onUpdateQuestionState || $[13] !== question || $[14] !== questionStates) {
    questionText = question.question;
    const questionState = questionStates[questionText];
    const textOptions = question.options.map(opt => toTextOption(opt, questionState?.notes));
    let t8;
    if ($[18] !== onUpdateQuestionState || $[19] !== question.multiSelect || $[20] !== questionText) {
      t8 = async (currentValue: string, setValue: (value: string) => void) => {
        const result = await editPromptInEditor(currentValue);
        if (result.content !== null && result.content !== currentValue) {
          setValue(result.content);
          onUpdateQuestionState(questionText, {
            textInputValue: result.content
          }, question.multiSelect ?? false);
        }
      };
      $[18] = onUpdateQuestionState;
      $[19] = question.multiSelect;
      $[20] = questionText;
      $[21] = t8;
    } else {
      t8 = $[21];
    }
    handleOpenEditor = t8;
    const t9 = question.multiSelect ? "Type something" : "Type something.";
    const t10 = questionState?.textInputValue ?? "";
    let t11;
    if ($[22] !== onUpdateQuestionState || $[23] !== question.multiSelect || $[24] !== questionText) {
      t11 = (value_0: string) => {
        otherTextRef.current[questionText] = value_0;
        onUpdateQuestionState(questionText, {
          textInputValue: value_0
        }, question.multiSelect ?? false);
      };
      $[22] = onUpdateQuestionState;
      $[23] = question.multiSelect;
      $[24] = questionText;
      $[25] = t11;
    } else {
      t11 = $[25];
    }
    let t12;
    if ($[26] !== t10 || $[27] !== t11 || $[28] !== t9) {
      t12 = {
        type: "input" as const,
        value: "__other__",
        label: "Other",
        placeholder: t9,
        initialValue: t10,
        onChange: t11
      };
      $[26] = t10;
      $[27] = t11;
      $[28] = t9;
      $[29] = t12;
    } else {
      t12 = $[29];
    }
    const otherOption = t12;
    t7 = [...textOptions, otherOption];
    $[12] = onUpdateQuestionState;
    $[13] = question;
    $[14] = questionStates;
    $[15] = handleOpenEditor;
    $[16] = questionText;
    $[17] = t7;
  } else {
    handleOpenEditor = $[15];
    questionText = $[16];
    t7 = $[17];
  }
  const options = t7;
  if (hasAnyPreview) {
    let t8;
    if ($[30] !== answers || $[31] !== currentQuestionIndex || $[32] !== hideSubmitTab || $[33] !== minContentHeight || $[34] !== minContentWidth || $[35] !== onAnswer || $[36] !== onCancel || $[37] !== onFinishPlanInterview || $[38] !== onRespondToClaude || $[39] !== onTabNext || $[40] !== onTabPrev || $[41] !== onTextInputFocus || $[42] !== onUpdateQuestionState || $[43] !== question || $[44] !== questionStates || $[45] !== questions || $[126] !== onAttachNoteImage) {
      t8 = <PreviewQuestionView question={question} questions={questions} currentQuestionIndex={currentQuestionIndex} answers={answers} questionStates={questionStates} hideSubmitTab={hideSubmitTab} minContentHeight={minContentHeight} minContentWidth={minContentWidth} onUpdateQuestionState={onUpdateQuestionState} onAnswer={onAnswer} onTextInputFocus={onTextInputFocus} onCancel={onCancel} onTabPrev={onTabPrev} onTabNext={onTabNext} onRespondToClaude={onRespondToClaude} onFinishPlanInterview={onFinishPlanInterview} onAttachNoteImage={onAttachNoteImage} />;
      $[30] = answers;
      $[31] = currentQuestionIndex;
      $[32] = hideSubmitTab;
      $[33] = minContentHeight;
      $[34] = minContentWidth;
      $[35] = onAnswer;
      $[36] = onCancel;
      $[37] = onFinishPlanInterview;
      $[38] = onRespondToClaude;
      $[39] = onTabNext;
      $[40] = onTabPrev;
      $[41] = onTextInputFocus;
      $[42] = onUpdateQuestionState;
      $[43] = question;
      $[44] = questionStates;
      $[45] = questions;
      $[126] = onAttachNoteImage;
      $[46] = t8;
    } else {
      t8 = $[46];
    }
    return t8;
  }
  let t8;
  if ($[47] !== isInPlanMode || $[48] !== planFilePath) {
    t8 = isInPlanMode && planFilePath && <Box flexDirection="column" gap={0}><Divider color="inactive" /><Text color="inactive">Planning: <FilePathLink filePath={planFilePath} /></Text></Box>;
    $[47] = isInPlanMode;
    $[48] = planFilePath;
    $[49] = t8;
  } else {
    t8 = $[49];
  }
  let t9;
  if ($[50] === Symbol.for("react.memo_cache_sentinel")) {
    t9 = <Box marginTop={-1}><Divider color="inactive" /></Box>;
    $[50] = t9;
  } else {
    t9 = $[50];
  }
  let t10;
  if ($[51] !== answers || $[52] !== currentQuestionIndex || $[53] !== hideSubmitTab || $[54] !== questions) {
    t10 = <QuestionNavigationBar questions={questions} currentQuestionIndex={currentQuestionIndex} answers={answers} hideSubmitTab={hideSubmitTab} />;
    $[51] = answers;
    $[52] = currentQuestionIndex;
    $[53] = hideSubmitTab;
    $[54] = questions;
    $[55] = t10;
  } else {
    t10 = $[55];
  }
  let t11;
  if ($[56] !== question.question) {
    t11 = <PermissionRequestTitle title={question.question} color="text" />;
    $[56] = question.question;
    $[57] = t11;
  } else {
    t11 = $[57];
  }
  let t12;
  const isSelectDisabled = isFooterFocused || noteTarget !== null;
  if ($[58] !== currentQuestionIndex || $[59] !== handleFocus || $[60] !== handleOpenEditor || $[61] !== isSelectDisabled || $[62] !== onAnswer || $[63] !== onCancel || $[64] !== onImagePaste || $[65] !== onRemoveImage || $[66] !== onSubmit || $[67] !== onUpdateQuestionState || $[68] !== options || $[69] !== pastedContents || $[70] !== question.multiSelect || $[71] !== question.question || $[72] !== questionStates || $[73] !== questionText || $[74] !== questions.length) {
    t12 = <Box marginTop={1}>{question.multiSelect ? <SelectMulti key={question.question} options={options} defaultValue={questionStates[question.question]?.selectedValue as string[] | undefined} onChange={values => {
        onUpdateQuestionState(questionText, {
          selectedValue: values
        }, true);
        const textInput = values.includes("__other__") ? otherTextRef.current[questionText] ?? questionStates[questionText]?.textInputValue : undefined;
        const finalValues = values.filter(_temp4).concat(textInput ? [textInput] : []);
        onAnswer(questionText, finalValues, undefined, false);
      }} onFocus={handleFocus} onCancel={onCancel} submitButtonText={currentQuestionIndex === questions.length - 1 ? "Submit" : "Next"} onSubmit={onSubmit} onDownFromLastItem={handleDownFromLastItem} isDisabled={isSelectDisabled} onOpenEditor={handleOpenEditor} onImagePaste={onImagePaste} pastedContents={pastedContents} onRemoveImage={onRemoveImage} /> : <Select key={question.question} options={options} defaultValue={questionStates[question.question]?.selectedValue as string | undefined} onChange={value_1 => {
        onUpdateQuestionState(questionText, {
          selectedValue: value_1
        }, false);
        const textInput_0 = value_1 === "__other__" ? questionStates[questionText]?.textInputValue : undefined;
        onAnswer(questionText, value_1, textInput_0);
      }} onFocus={handleFocus} onCancel={onCancel} onDownFromLastItem={handleDownFromLastItem} isDisabled={isSelectDisabled} layout="compact-vertical" onOpenEditor={handleOpenEditor} onImagePaste={onImagePaste} pastedContents={pastedContents} onRemoveImage={onRemoveImage} />}</Box>;
    $[58] = currentQuestionIndex;
    $[59] = handleFocus;
    $[60] = handleOpenEditor;
    $[61] = isSelectDisabled;
    $[62] = onAnswer;
    $[63] = onCancel;
    $[64] = onImagePaste;
    $[65] = onRemoveImage;
    $[66] = onSubmit;
    $[67] = onUpdateQuestionState;
    $[68] = options;
    $[69] = pastedContents;
    $[70] = question.multiSelect;
    $[71] = question.question;
    $[72] = questionStates;
    $[73] = questionText;
    $[74] = questions.length;
    $[75] = t12;
  } else {
    t12 = $[75];
  }
  let t13;
  if ($[76] === Symbol.for("react.memo_cache_sentinel")) {
    t13 = <Divider color="inactive" />;
    $[76] = t13;
  } else {
    t13 = $[76];
  }
  let t14;
  if ($[77] !== footerIndex || $[78] !== isFooterFocused) {
    t14 = isFooterFocused && footerIndex === 0 ? <Text color="suggestion">{figures.pointer}</Text> : <Text> </Text>;
    $[77] = footerIndex;
    $[78] = isFooterFocused;
    $[79] = t14;
  } else {
    t14 = $[79];
  }
  const t15 = isFooterFocused && footerIndex === 0 ? "suggestion" : undefined;
  const t16 = options.length + 1;
  let t17;
  if ($[80] !== t15 || $[81] !== t16) {
    t17 = <Text color={t15}>{t16}. Chat about this</Text>;
    $[80] = t15;
    $[81] = t16;
    $[82] = t17;
  } else {
    t17 = $[82];
  }
  let t18;
  if ($[83] !== t14 || $[84] !== t17) {
    t18 = <Box flexDirection="row" gap={1}>{t14}{t17}</Box>;
    $[83] = t14;
    $[84] = t17;
    $[85] = t18;
  } else {
    t18 = $[85];
  }
  let t19;
  if ($[86] !== footerIndex || $[87] !== isFooterFocused || $[88] !== isInPlanMode || $[89] !== options.length) {
    t19 = isInPlanMode && <Box flexDirection="row" gap={1}>{isFooterFocused && footerIndex === 1 ? <Text color="suggestion">{figures.pointer}</Text> : <Text> </Text>}<Text color={isFooterFocused && footerIndex === 1 ? "suggestion" : undefined}>{options.length + 2}. Skip interview and plan immediately</Text></Box>;
    $[86] = footerIndex;
    $[87] = isFooterFocused;
    $[88] = isInPlanMode;
    $[89] = options.length;
    $[90] = t19;
  } else {
    t19 = $[90];
  }
  let t20;
  if ($[91] !== t18 || $[92] !== t19) {
    t20 = <Box flexDirection="column">{t13}{t18}{t19}</Box>;
    $[91] = t18;
    $[92] = t19;
    $[93] = t20;
  } else {
    t20 = $[93];
  }
  let t21;
  if ($[94] !== questions.length) {
    t21 = questions.length === 1 ? <>{figures.arrowUp}/{figures.arrowDown} to navigate</> : "Tab/Arrow keys to navigate";
    $[94] = questions.length;
    $[95] = t21;
  } else {
    t21 = $[95];
  }
  let t22;
  if ($[96] !== isOtherFocused || $[124] !== noteTarget) {
    t22 = noteTarget !== null || isOtherFocused ? editorName && <> · ctrl+g to edit in {editorName}</> : " · n to add notes";
    $[96] = isOtherFocused;
    $[124] = noteTarget;
    $[97] = t22;
  } else {
    t22 = $[97];
  }
  let t23;
  if ($[98] !== t21 || $[99] !== t22 || $[125] !== noteTarget) {
    t23 = <Box marginTop={1}><Text color="inactive" dimColor={true}>{noteTarget !== null ? <>Enter or Esc to save the note{t22}</> : <>Enter to select ·{" "}{t21}{t22}{" "}· Esc to cancel</>}</Text></Box>;
    $[98] = t21;
    $[99] = t22;
    $[125] = noteTarget;
    $[100] = t23;
  } else {
    t23 = $[100];
  }
  let tNoteEditor;
  if ($[114] !== columns || $[115] !== noteCursorOffset || $[116] !== noteTarget || $[117] !== notes || $[118] !== onTextInputFocus || $[119] !== onUpdateQuestionState || $[120] !== question.multiSelect || $[121] !== questionText || $[127] !== onAttachNoteImage) {
    const noteLabel = `Note on "${noteTarget}":`;
    tNoteEditor = noteTarget !== null && <Box marginTop={1} marginLeft={2} flexDirection="row" gap={1}><Text color="suggestion">{noteLabel}</Text><NoteInput value={notes?.[noteTarget] ?? ""} placeholder="Add a note on this option, or paste an image…" onChange={value_2 => {
        onUpdateQuestionState(questionText, {
          notes: {
            ...notes,
            [noteTarget]: value_2
          }
        }, question.multiSelect ?? false);
      }} onSubmit={() => {
        setNoteTarget(null);
        onTextInputFocus(false);
      }} columns={Math.max(20, columns - stringWidth(noteLabel) - 4)} cursorOffset={noteCursorOffset} onChangeCursorOffset={setNoteCursorOffset} onAttachImage={onAttachNoteImage} /></Box>;
    $[114] = columns;
    $[115] = noteCursorOffset;
    $[116] = noteTarget;
    $[117] = notes;
    $[118] = onTextInputFocus;
    $[119] = onUpdateQuestionState;
    $[120] = question.multiSelect;
    $[121] = questionText;
    $[127] = onAttachNoteImage;
    $[122] = tNoteEditor;
  } else {
    tNoteEditor = $[122];
  }
  let t24;
  if ($[101] !== minContentHeight || $[102] !== t12 || $[103] !== t20 || $[104] !== t23 || $[123] !== tNoteEditor) {
    t24 = <Box flexDirection="column" minHeight={minContentHeight}>{t12}{tNoteEditor}{t20}{t23}</Box>;
    $[101] = minContentHeight;
    $[102] = t12;
    $[103] = t20;
    $[104] = t23;
    $[123] = tNoteEditor;
    $[105] = t24;
  } else {
    t24 = $[105];
  }
  let t25;
  if ($[106] !== t10 || $[107] !== t11 || $[108] !== t24) {
    t25 = <Box flexDirection="column" paddingTop={0}>{t10}{t11}{t24}</Box>;
    $[106] = t10;
    $[107] = t11;
    $[108] = t24;
    $[109] = t25;
  } else {
    t25 = $[109];
  }
  let t26;
  if ($[111] !== t25 || $[112] !== t8) {
    t26 = <Box flexDirection="column" marginTop={0} tabIndex={0} autoFocus={true}>{t8}{t9}{t25}</Box>;
    $[111] = t25;
    $[112] = t8;
    $[113] = t26;
  } else {
    t26 = $[113];
  }
  return t26;
}
function _temp4(v: string) {
  return v !== "__other__";
}
function _temp3(opt_0: QuestionOption) {
  return opt_0.preview;
}
function toTextOption(opt: QuestionOption, notes: OptionNotes | undefined) {
  const note = normalizeNote(notes?.[opt.label] ?? "");
  return {
    type: "text" as const,
    value: opt.label,
    label: opt.label,
    description: note ? [opt.description, `⎿ ${note}`].filter(Boolean).join("\n") : opt.description
  };
}
function _temp(s: AppState) {
  return s.toolPermissionContext.mode;
}
