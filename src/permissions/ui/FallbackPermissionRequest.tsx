import { c as _c } from "react-compiler-runtime";
import React, { useCallback, useMemo } from 'react';
import { getOriginalCwd } from 'src/platform/bootstrap/state.js';
import { Box, Text, useTheme } from 'src/terminal/ink.js';
import { shouldShowAlwaysAllowOptions } from 'src/permissions/permissionsLoader.js';
import { truncateToLines } from 'src/shared/text/stringUtils.js';
import { usePermissionRequestLogging } from 'src/permissions/ui/hooks.js';
import { PermissionDialog } from 'src/permissions/ui/PermissionDialog.js';
import { PermissionPrompt, type PermissionPromptOption, type ToolAnalyticsContext } from 'src/permissions/ui/PermissionPrompt.js';
import type { PermissionRequestProps } from 'src/permissions/ui/PermissionRequest.js';
import { PermissionRuleExplanation } from 'src/permissions/ui/PermissionRuleExplanation.js';
type FallbackOptionValue = 'yes' | 'yes-dont-ask-again' | 'no';
export function FallbackPermissionRequest(t0: PermissionRequestProps) {
  const $ = _c(57);
  const {
    toolUseConfirm,
    onDone,
    onReject,
    workerBadge
  } = t0;
  const [theme] = useTheme();
  let originalUserFacingName;
  let t1;
  if ($[0] !== toolUseConfirm.input || $[1] !== toolUseConfirm.tool) {
    originalUserFacingName = toolUseConfirm.tool.userFacingName(toolUseConfirm.input as never);
    t1 = originalUserFacingName.endsWith(" (MCP)") ? originalUserFacingName.slice(0, -6) : originalUserFacingName;
    $[0] = toolUseConfirm.input;
    $[1] = toolUseConfirm.tool;
    $[2] = originalUserFacingName;
    $[3] = t1;
  } else {
    originalUserFacingName = $[2];
    t1 = $[3];
  }
  const userFacingName = t1;
  usePermissionRequestLogging(toolUseConfirm);
  let t3;
  if ($[4] !== onDone || $[5] !== onReject || $[6] !== toolUseConfirm) {
    t3 = (value: FallbackOptionValue, feedback?: string) => {
      bb8: switch (value) {
        case "yes":
          {
            toolUseConfirm.onAllow(toolUseConfirm.input, [], feedback);
            onDone();
            break bb8;
          }
        case "yes-dont-ask-again":
          {
            toolUseConfirm.onAllow(toolUseConfirm.input, [{
              type: "addRules",
              rules: [{
                toolName: toolUseConfirm.tool.name
              }],
              behavior: "allow",
              destination: "localSettings"
            }]);
            onDone();
            break bb8;
          }
        case "no":
          {
            toolUseConfirm.onReject(feedback);
            onReject();
            onDone();
          }
      }
    };
    $[4] = onDone;
    $[5] = onReject;
    $[6] = toolUseConfirm;
    $[7] = t3;
  } else {
    t3 = $[7];
  }
  const handleSelect = t3;
  let t4;
  if ($[8] !== onDone || $[9] !== onReject || $[10] !== toolUseConfirm) {
    t4 = () => {
      toolUseConfirm.onReject();
      onReject();
      onDone();
    };
    $[8] = onDone;
    $[9] = onReject;
    $[10] = toolUseConfirm;
    $[11] = t4;
  } else {
    t4 = $[11];
  }
  const handleCancel = t4;
  let t5;
  if ($[12] === Symbol.for("react.memo_cache_sentinel")) {
    t5 = getOriginalCwd();
    $[12] = t5;
  } else {
    t5 = $[12];
  }
  const originalCwd = t5;
  let t6;
  if ($[13] === Symbol.for("react.memo_cache_sentinel")) {
    t6 = shouldShowAlwaysAllowOptions();
    $[13] = t6;
  } else {
    t6 = $[13];
  }
  const showAlwaysAllowOptions = t6;
  let t7;
  if ($[14] === Symbol.for("react.memo_cache_sentinel")) {
    t7 = {
      label: "Yes",
      value: "yes",
      feedbackConfig: {
        type: "accept"
      }
    };
    $[14] = t7;
  } else {
    t7 = $[14];
  }
  let result: PermissionPromptOption<FallbackOptionValue>[];
  if ($[15] !== userFacingName) {
    result = [t7];
    if (showAlwaysAllowOptions) {
      const t8 = <Text bold={true}>{userFacingName}</Text>;
      let t9;
      if ($[17] === Symbol.for("react.memo_cache_sentinel")) {
        t9 = <Text bold={true}>{originalCwd}</Text>;
        $[17] = t9;
      } else {
        t9 = $[17];
      }
      let t10;
      if ($[18] !== t8) {
        t10 = {
          label: <Text>Yes, and don't ask again for {t8}{" "}commands in {t9}</Text>,
          value: "yes-dont-ask-again"
        };
        $[18] = t8;
        $[19] = t10;
      } else {
        t10 = $[19];
      }
      result.push(t10);
    }
    let t8;
    if ($[20] === Symbol.for("react.memo_cache_sentinel")) {
      t8 = {
        label: "No",
        value: "no",
        feedbackConfig: {
          type: "reject"
        }
      };
      $[20] = t8;
    } else {
      t8 = $[20];
    }
    result.push(t8);
    $[15] = userFacingName;
    $[16] = result;
  } else {
    result = $[16];
  }
  const options = result;
  let t8;
  if ($[21] !== toolUseConfirm.tool.name) {
    t8 = toolUseConfirm.tool.name;
    $[21] = toolUseConfirm.tool.name;
    $[22] = t8;
  } else {
    t8 = $[22];
  }
  const t9 = toolUseConfirm.tool.isMcp ?? false;
  let t10;
  if ($[23] !== t8 || $[24] !== t9) {
    t10 = {
      toolName: t8,
      isMcp: t9
    };
    $[23] = t8;
    $[24] = t9;
    $[25] = t10;
  } else {
    t10 = $[25];
  }
  const toolAnalyticsContext = t10;
  let t11;
  if ($[26] !== theme || $[27] !== toolUseConfirm.input || $[28] !== toolUseConfirm.tool) {
    t11 = toolUseConfirm.tool.renderToolUseMessage(toolUseConfirm.input as never, {
      theme,
      verbose: true
    });
    $[26] = theme;
    $[27] = toolUseConfirm.input;
    $[28] = toolUseConfirm.tool;
    $[29] = t11;
  } else {
    t11 = $[29];
  }
  let t12;
  if ($[30] !== originalUserFacingName) {
    t12 = originalUserFacingName.endsWith(" (MCP)") ? <Text dimColor={true}> (MCP)</Text> : "";
    $[30] = originalUserFacingName;
    $[31] = t12;
  } else {
    t12 = $[31];
  }
  let t13;
  if ($[32] !== t11 || $[33] !== t12 || $[34] !== userFacingName) {
    t13 = <Text>{userFacingName}({t11}){t12}</Text>;
    $[32] = t11;
    $[33] = t12;
    $[34] = userFacingName;
    $[35] = t13;
  } else {
    t13 = $[35];
  }
  let t14;
  if ($[36] !== toolUseConfirm.description) {
    t14 = truncateToLines(toolUseConfirm.description, 3);
    $[36] = toolUseConfirm.description;
    $[37] = t14;
  } else {
    t14 = $[37];
  }
  let t15;
  if ($[38] !== t14) {
    t15 = <Text dimColor={true}>{t14}</Text>;
    $[38] = t14;
    $[39] = t15;
  } else {
    t15 = $[39];
  }
  let t16;
  if ($[40] !== t13 || $[41] !== t15) {
    t16 = <Box flexDirection="column" paddingX={2} paddingY={1}>{t13}{t15}</Box>;
    $[40] = t13;
    $[41] = t15;
    $[42] = t16;
  } else {
    t16 = $[42];
  }
  let t17;
  if ($[43] !== toolUseConfirm.permissionResult) {
    t17 = <PermissionRuleExplanation permissionResult={toolUseConfirm.permissionResult} toolType="tool" />;
    $[43] = toolUseConfirm.permissionResult;
    $[44] = t17;
  } else {
    t17 = $[44];
  }
  let t18;
  if ($[45] !== handleCancel || $[46] !== handleSelect || $[47] !== options || $[48] !== toolAnalyticsContext) {
    t18 = <PermissionPrompt options={options} onSelect={handleSelect} onCancel={handleCancel} toolAnalyticsContext={toolAnalyticsContext} />;
    $[45] = handleCancel;
    $[46] = handleSelect;
    $[47] = options;
    $[48] = toolAnalyticsContext;
    $[49] = t18;
  } else {
    t18 = $[49];
  }
  let t19;
  if ($[50] !== t17 || $[51] !== t18) {
    t19 = <Box flexDirection="column">{t17}{t18}</Box>;
    $[50] = t17;
    $[51] = t18;
    $[52] = t19;
  } else {
    t19 = $[52];
  }
  let t20;
  if ($[53] !== t16 || $[54] !== t19 || $[55] !== workerBadge) {
    t20 = <PermissionDialog title="Tool use" workerBadge={workerBadge}>{t16}{t19}</PermissionDialog>;
    $[53] = t16;
    $[54] = t19;
    $[55] = workerBadge;
    $[56] = t20;
  } else {
    t20 = $[56];
  }
  return t20;
}
