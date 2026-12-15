import { c as _c } from "react-compiler-runtime";
import { basename } from 'path';
import React from 'react';
import type { z } from 'zod/v4';
import { Text } from 'src/terminal/ink.js';
import { NotebookEditTool } from 'src/tools/NotebookEditTool/NotebookEditTool.js';
import { logError } from 'src/shared/log.js';
import { FilePermissionDialog } from 'src/permissions/ui/FilePermissionDialog/FilePermissionDialog.js';
import type { PermissionRequestProps } from 'src/permissions/ui/PermissionRequest.js';
import { NotebookEditToolDiff } from 'src/permissions/ui/NotebookEditPermissionRequest/NotebookEditToolDiff.js';
type NotebookEditInput = z.infer<typeof NotebookEditTool.inputSchema>;
export function NotebookEditPermissionRequest(props: PermissionRequestProps) {
  const $ = _c(50);
  const parseInput = _temp;
  let T0;
  let T1;
  let T2;
  let notebook_path;
  let parsed;
  let t0;
  let t1;
  let t10;
  let t2;
  let t3;
  let t4;
  let t5;
  let t6;
  let t7;
  let t8;
  let t9;
  if ($[0] !== props.onDone || $[1] !== props.onReject || $[2] !== props.toolUseConfirm || $[3] !== props.toolUseContext || $[4] !== props.workerBadge) {
    parsed = parseInput(props.toolUseConfirm.input);
    const {
      notebook_path: t11,
      edit_mode
    } = parsed;
    notebook_path = t11;
    const editTypeText = edit_mode === "insert" ? "insert this cell into" : edit_mode === "delete" ? "delete this cell from" : "make this edit to";
    T2 = FilePermissionDialog;
    t5 = props.toolUseConfirm;
    t6 = props.toolUseContext;
    t7 = props.onDone;
    t8 = props.onReject;
    t9 = props.workerBadge;
    t10 = "Edit notebook";
    T1 = Text;
    t2 = "Do you want to ";
    t3 = editTypeText;
    t4 = " ";
    T0 = Text;
    t0 = true;
    t1 = basename(notebook_path);
    $[0] = props.onDone;
    $[1] = props.onReject;
    $[2] = props.toolUseConfirm;
    $[3] = props.toolUseContext;
    $[4] = props.workerBadge;
    $[5] = T0;
    $[6] = T1;
    $[7] = T2;
    $[8] = notebook_path;
    $[9] = parsed;
    $[10] = t0;
    $[11] = t1;
    $[12] = t10;
    $[13] = t2;
    $[14] = t3;
    $[15] = t4;
    $[16] = t5;
    $[17] = t6;
    $[18] = t7;
    $[19] = t8;
    $[20] = t9;
  } else {
    T0 = $[5];
    T1 = $[6];
    T2 = $[7];
    notebook_path = $[8];
    parsed = $[9];
    t0 = $[10];
    t1 = $[11];
    t10 = $[12];
    t2 = $[13];
    t3 = $[14];
    t4 = $[15];
    t5 = $[16];
    t6 = $[17];
    t7 = $[18];
    t8 = $[19];
    t9 = $[20];
  }
  let t11;
  if ($[21] !== T0 || $[22] !== t0 || $[23] !== t1) {
    t11 = <T0 bold={t0}>{t1}</T0>;
    $[21] = T0;
    $[22] = t0;
    $[23] = t1;
    $[24] = t11;
  } else {
    t11 = $[24];
  }
  let t12;
  if ($[25] !== T1 || $[26] !== t11 || $[27] !== t2 || $[28] !== t3 || $[29] !== t4) {
    t12 = <T1>{t2}{t3}{t4}{t11}?</T1>;
    $[25] = T1;
    $[26] = t11;
    $[27] = t2;
    $[28] = t3;
    $[29] = t4;
    $[30] = t12;
  } else {
    t12 = $[30];
  }
  const t13 = props.verbose ? 120 : 80;
  let t14;
  if ($[31] !== parsed.cell_id || $[32] !== parsed.cell_type || $[33] !== parsed.edit_mode || $[34] !== parsed.new_source || $[35] !== parsed.notebook_path || $[36] !== props.verbose || $[37] !== t13) {
    t14 = <NotebookEditToolDiff notebook_path={parsed.notebook_path} cell_id={parsed.cell_id} new_source={parsed.new_source} cell_type={parsed.cell_type} edit_mode={parsed.edit_mode} verbose={props.verbose} width={t13} />;
    $[31] = parsed.cell_id;
    $[32] = parsed.cell_type;
    $[33] = parsed.edit_mode;
    $[34] = parsed.new_source;
    $[35] = parsed.notebook_path;
    $[36] = props.verbose;
    $[37] = t13;
    $[38] = t14;
  } else {
    t14 = $[38];
  }
  let t15;
  if ($[39] !== T2 || $[40] !== notebook_path || $[41] !== t10 || $[42] !== t12 || $[43] !== t14 || $[44] !== t5 || $[45] !== t6 || $[46] !== t7 || $[47] !== t8 || $[48] !== t9) {
    t15 = <T2 toolUseConfirm={t5} toolUseContext={t6} onDone={t7} onReject={t8} workerBadge={t9} title={t10} question={t12} content={t14} path={notebook_path} parseInput={parseInput} />;
    $[39] = T2;
    $[40] = notebook_path;
    $[41] = t10;
    $[42] = t12;
    $[43] = t14;
    $[44] = t5;
    $[45] = t6;
    $[46] = t7;
    $[47] = t8;
    $[48] = t9;
    $[49] = t15;
  } else {
    t15 = $[49];
  }
  return t15;
}
function _temp(input: unknown): NotebookEditInput {
  const result = NotebookEditTool.inputSchema.safeParse(input);
  if (!result.success) {
    logError(new Error(`Failed to parse notebook edit input: ${result.error.message}`));
    return {
      notebook_path: "",
      new_source: "",
      cell_id: ""
    } as NotebookEditInput;
  }
  return result.data;
}
