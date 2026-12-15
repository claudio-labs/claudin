import { c as _c } from "react-compiler-runtime";
import React, { useCallback, useMemo } from 'react';
import { logError } from 'src/shared/log.js';
import { getOriginalCwd } from 'src/platform/bootstrap/state.js';
import { Box, Text } from 'src/terminal/ink.js';
import { SKILL_TOOL_NAME } from 'src/tools/SkillTool/constants.js';
import { SkillTool } from 'src/tools/SkillTool/SkillTool.js';
import { shouldShowAlwaysAllowOptions } from 'src/permissions/permissionsLoader.js';
import { usePermissionRequestLogging } from 'src/permissions/ui/hooks.js';
import { PermissionDialog } from 'src/permissions/ui/PermissionDialog.js';
import { PermissionPrompt, type PermissionPromptOption, type ToolAnalyticsContext } from 'src/permissions/ui/PermissionPrompt.js';
import type { PermissionRequestProps } from 'src/permissions/ui/PermissionRequest.js';
import { PermissionRuleExplanation } from 'src/permissions/ui/PermissionRuleExplanation.js';
type SkillOptionValue = 'yes' | 'yes-exact' | 'yes-prefix' | 'no';
export function SkillPermissionRequest(props: PermissionRequestProps) {
  const $ = _c(50);
  const {
    toolUseConfirm,
    onDone,
    onReject,
    workerBadge
  } = props;
  const parseInput = _temp;
  let t0;
  if ($[0] !== toolUseConfirm.input) {
    t0 = parseInput(toolUseConfirm.input);
    $[0] = toolUseConfirm.input;
    $[1] = t0;
  } else {
    t0 = $[1];
  }
  const skill = t0;
  const commandObj = toolUseConfirm.permissionResult.behavior === "ask" && toolUseConfirm.permissionResult.metadata && "command" in toolUseConfirm.permissionResult.metadata ? toolUseConfirm.permissionResult.metadata.command : undefined;
  usePermissionRequestLogging(toolUseConfirm);
  let t2;
  if ($[2] === Symbol.for("react.memo_cache_sentinel")) {
    t2 = getOriginalCwd();
    $[2] = t2;
  } else {
    t2 = $[2];
  }
  const originalCwd = t2;
  let t3;
  if ($[3] === Symbol.for("react.memo_cache_sentinel")) {
    t3 = shouldShowAlwaysAllowOptions();
    $[3] = t3;
  } else {
    t3 = $[3];
  }
  const showAlwaysAllowOptions = t3;
  let t4;
  if ($[4] === Symbol.for("react.memo_cache_sentinel")) {
    t4 = [{
      label: "Yes",
      value: "yes",
      feedbackConfig: {
        type: "accept"
      }
    }];
    $[4] = t4;
  } else {
    t4 = $[4];
  }
  const baseOptions = t4;
  let alwaysAllowOptions;
  if ($[5] !== skill) {
    alwaysAllowOptions = [] as PermissionPromptOption<SkillOptionValue>[];
    if (showAlwaysAllowOptions) {
      const t5 = <Text bold={true}>{skill}</Text>;
      let t6;
      if ($[7] === Symbol.for("react.memo_cache_sentinel")) {
        t6 = <Text bold={true}>{originalCwd}</Text>;
        $[7] = t6;
      } else {
        t6 = $[7];
      }
      let t7;
      if ($[8] !== t5) {
        t7 = {
          label: <Text>Yes, and don't ask again for {t5} in{" "}{t6}</Text>,
          value: "yes-exact"
        };
        $[8] = t5;
        $[9] = t7;
      } else {
        t7 = $[9];
      }
      alwaysAllowOptions.push(t7);
      const spaceIndex = skill.indexOf(" ");
      if (spaceIndex > 0) {
        const commandPrefix = skill.substring(0, spaceIndex);
        const t8 = commandPrefix + ":*";
        let t9;
        if ($[10] !== t8) {
          t9 = <Text bold={true}>{t8}</Text>;
          $[10] = t8;
          $[11] = t9;
        } else {
          t9 = $[11];
        }
        let t10;
        if ($[12] === Symbol.for("react.memo_cache_sentinel")) {
          t10 = <Text bold={true}>{originalCwd}</Text>;
          $[12] = t10;
        } else {
          t10 = $[12];
        }
        let t11;
        if ($[13] !== t9) {
          t11 = {
            label: <Text>Yes, and don't ask again for{" "}{t9} commands in{" "}{t10}</Text>,
            value: "yes-prefix"
          };
          $[13] = t9;
          $[14] = t11;
        } else {
          t11 = $[14];
        }
        alwaysAllowOptions.push(t11);
      }
    }
    $[5] = skill;
    $[6] = alwaysAllowOptions;
  } else {
    alwaysAllowOptions = $[6];
  }
  let t5;
  if ($[15] === Symbol.for("react.memo_cache_sentinel")) {
    t5 = {
      label: "No",
      value: "no",
      feedbackConfig: {
        type: "reject"
      }
    };
    $[15] = t5;
  } else {
    t5 = $[15];
  }
  const noOption = t5;
  let t6;
  if ($[16] !== alwaysAllowOptions) {
    t6 = [...baseOptions, ...alwaysAllowOptions, noOption];
    $[16] = alwaysAllowOptions;
    $[17] = t6;
  } else {
    t6 = $[17];
  }
  const options = t6;
  let t7;
  if ($[18] !== toolUseConfirm.tool.name) {
    t7 = toolUseConfirm.tool.name;
    $[18] = toolUseConfirm.tool.name;
    $[19] = t7;
  } else {
    t7 = $[19];
  }
  const t8 = toolUseConfirm.tool.isMcp ?? false;
  let t9;
  if ($[20] !== t7 || $[21] !== t8) {
    t9 = {
      toolName: t7,
      isMcp: t8
    };
    $[20] = t7;
    $[21] = t8;
    $[22] = t9;
  } else {
    t9 = $[22];
  }
  const toolAnalyticsContext = t9;
  let t10;
  if ($[23] !== onDone || $[24] !== onReject || $[25] !== skill || $[26] !== toolUseConfirm) {
    t10 = (value: SkillOptionValue, feedback?: string) => {
      bb33: switch (value) {
        case "yes":
          {
            toolUseConfirm.onAllow(toolUseConfirm.input, [], feedback);
            onDone();
            break bb33;
          }
        case "yes-exact":
          {
            toolUseConfirm.onAllow(toolUseConfirm.input, [{
              type: "addRules",
              rules: [{
                toolName: SKILL_TOOL_NAME,
                ruleContent: skill
              }],
              behavior: "allow",
              destination: "localSettings"
            }]);
            onDone();
            break bb33;
          }
        case "yes-prefix":
          {
            const spaceIndex_0 = skill.indexOf(" ");
            const commandPrefix_0 = spaceIndex_0 > 0 ? skill.substring(0, spaceIndex_0) : skill;
            toolUseConfirm.onAllow(toolUseConfirm.input, [{
              type: "addRules",
              rules: [{
                toolName: SKILL_TOOL_NAME,
                ruleContent: `${commandPrefix_0}:*`
              }],
              behavior: "allow",
              destination: "localSettings"
            }]);
            onDone();
            break bb33;
          }
        case "no":
          {
            toolUseConfirm.onReject(feedback);
            onReject();
            onDone();
          }
      }
    };
    $[23] = onDone;
    $[24] = onReject;
    $[25] = skill;
    $[26] = toolUseConfirm;
    $[27] = t10;
  } else {
    t10 = $[27];
  }
  const handleSelect = t10;
  let t11;
  if ($[28] !== onDone || $[29] !== onReject || $[30] !== toolUseConfirm) {
    t11 = () => {
      toolUseConfirm.onReject();
      onReject();
      onDone();
    };
    $[28] = onDone;
    $[29] = onReject;
    $[30] = toolUseConfirm;
    $[31] = t11;
  } else {
    t11 = $[31];
  }
  const handleCancel = t11;
  const t12 = `Use skill "${skill}"?`;
  let t13;
  if ($[32] === Symbol.for("react.memo_cache_sentinel")) {
    t13 = <Text>Claude may use instructions, code, or files from this Skill.</Text>;
    $[32] = t13;
  } else {
    t13 = $[32];
  }
  const t14 = commandObj?.description;
  let t15;
  if ($[33] !== t14) {
    t15 = <Box flexDirection="column" paddingX={2} paddingY={1}><Text dimColor={true}>{t14}</Text></Box>;
    $[33] = t14;
    $[34] = t15;
  } else {
    t15 = $[34];
  }
  let t16;
  if ($[35] !== toolUseConfirm.permissionResult) {
    t16 = <PermissionRuleExplanation permissionResult={toolUseConfirm.permissionResult} toolType="tool" />;
    $[35] = toolUseConfirm.permissionResult;
    $[36] = t16;
  } else {
    t16 = $[36];
  }
  let t17;
  if ($[37] !== handleCancel || $[38] !== handleSelect || $[39] !== options || $[40] !== toolAnalyticsContext) {
    t17 = <PermissionPrompt options={options} onSelect={handleSelect} onCancel={handleCancel} toolAnalyticsContext={toolAnalyticsContext} />;
    $[37] = handleCancel;
    $[38] = handleSelect;
    $[39] = options;
    $[40] = toolAnalyticsContext;
    $[41] = t17;
  } else {
    t17 = $[41];
  }
  let t18;
  if ($[42] !== t16 || $[43] !== t17) {
    t18 = <Box flexDirection="column">{t16}{t17}</Box>;
    $[42] = t16;
    $[43] = t17;
    $[44] = t18;
  } else {
    t18 = $[44];
  }
  let t19;
  if ($[45] !== t12 || $[46] !== t15 || $[47] !== t18 || $[48] !== workerBadge) {
    t19 = <PermissionDialog title={t12} workerBadge={workerBadge}>{t13}{t15}{t18}</PermissionDialog>;
    $[45] = t12;
    $[46] = t15;
    $[47] = t18;
    $[48] = workerBadge;
    $[49] = t19;
  } else {
    t19 = $[49];
  }
  return t19;
}
function _temp(input: unknown): string {
  const result = SkillTool.inputSchema.safeParse(input);
  if (!result.success) {
    logError(new Error(`Failed to parse skill tool input: ${result.error.message}`));
    return "";
  }
  return result.data.skill;
}
