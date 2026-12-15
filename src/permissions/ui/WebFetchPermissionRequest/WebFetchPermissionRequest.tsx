import { c as _c } from "react-compiler-runtime";
import React, { useMemo } from 'react';
import { Box, Text, useTheme } from 'src/terminal/ink.js';
import { WebFetchTool } from 'src/tools/WebFetchTool/WebFetchTool.js';
import { shouldShowAlwaysAllowOptions } from 'src/permissions/permissionsLoader.js';
import { type OptionWithDescription, Select } from 'src/terminal/custom-select/select.js';
import { usePermissionRequestLogging } from 'src/permissions/ui/hooks.js';
import { PermissionDialog } from 'src/permissions/ui/PermissionDialog.js';
import type { PermissionRequestProps } from 'src/permissions/ui/PermissionRequest.js';
import { PermissionRuleExplanation } from 'src/permissions/ui/PermissionRuleExplanation.js';
type WebFetchOptionValue = 'yes' | 'yes-dont-ask-again-domain' | 'no';
function inputToPermissionRuleContent(input: {
  [k: string]: unknown;
}): string {
  try {
    const parsedInput = WebFetchTool.inputSchema.safeParse(input);
    if (!parsedInput.success) {
      return `input:${input.toString()}`;
    }
    const {
      url
    } = parsedInput.data;
    const hostname = new URL(url).hostname;
    return `domain:${hostname}`;
  } catch {
    return `input:${input.toString()}`;
  }
}
export function WebFetchPermissionRequest(t0: PermissionRequestProps) {
  const $ = _c(40);
  const {
    toolUseConfirm,
    onDone,
    onReject,
    verbose,
    workerBadge
  } = t0;
  const [theme] = useTheme();
  const {
    url
  } = toolUseConfirm.input as {
    url: string;
  };
  let t1;
  if ($[0] !== url) {
    t1 = new URL(url);
    $[0] = url;
    $[1] = t1;
  } else {
    t1 = $[1];
  }
  const hostname = t1.hostname;
  usePermissionRequestLogging(toolUseConfirm);
  let t3;
  if ($[2] === Symbol.for("react.memo_cache_sentinel")) {
    t3 = shouldShowAlwaysAllowOptions();
    $[2] = t3;
  } else {
    t3 = $[2];
  }
  const showAlwaysAllowOptions = t3;
  let t4;
  if ($[3] === Symbol.for("react.memo_cache_sentinel")) {
    t4 = {
      label: "Yes",
      value: "yes"
    };
    $[3] = t4;
  } else {
    t4 = $[3];
  }
  let result: OptionWithDescription<WebFetchOptionValue>[];
  if ($[4] !== hostname) {
    result = [t4];
    if (showAlwaysAllowOptions) {
      const t5 = <Text bold={true}>{hostname}</Text>;
      let t6;
      if ($[6] !== t5) {
        t6 = {
          label: <Text>Yes, and don't ask again for {t5}</Text>,
          value: "yes-dont-ask-again-domain"
        };
        $[6] = t5;
        $[7] = t6;
      } else {
        t6 = $[7];
      }
      result.push(t6);
    }
    let t5;
    if ($[8] === Symbol.for("react.memo_cache_sentinel")) {
      t5 = {
        label: <Text>No, and tell Claude what to do differently <Text bold={true}>(esc)</Text></Text>,
        value: "no"
      };
      $[8] = t5;
    } else {
      t5 = $[8];
    }
    result.push(t5);
    $[4] = hostname;
    $[5] = result;
  } else {
    result = $[5];
  }
  const options = result;
  let t5;
  if ($[9] !== onDone || $[10] !== onReject || $[11] !== toolUseConfirm) {
    t5 = function onChange(newValue: WebFetchOptionValue) {
      bb8: switch (newValue) {
        case "yes":
          {
            toolUseConfirm.onAllow(toolUseConfirm.input, []);
            onDone();
            break bb8;
          }
        case "yes-dont-ask-again-domain":
          {
            const ruleContent = inputToPermissionRuleContent(toolUseConfirm.input);
            const ruleValue = {
              toolName: toolUseConfirm.tool.name,
              ruleContent
            };
            toolUseConfirm.onAllow(toolUseConfirm.input, [{
              type: "addRules",
              rules: [ruleValue],
              behavior: "allow",
              destination: "localSettings"
            }]);
            onDone();
            break bb8;
          }
        case "no":
          {
            toolUseConfirm.onReject();
            onReject();
            onDone();
          }
      }
    };
    $[9] = onDone;
    $[10] = onReject;
    $[11] = toolUseConfirm;
    $[12] = t5;
  } else {
    t5 = $[12];
  }
  const onChange = t5;
  let t6;
  if ($[13] !== theme || $[14] !== toolUseConfirm.input || $[15] !== verbose) {
    t6 = WebFetchTool.renderToolUseMessage(toolUseConfirm.input as {
      url: string;
      prompt: string;
    }, {
      theme,
      verbose
    });
    $[13] = theme;
    $[14] = toolUseConfirm.input;
    $[15] = verbose;
    $[16] = t6;
  } else {
    t6 = $[16];
  }
  let t7;
  if ($[17] !== t6) {
    t7 = <Text>{t6}</Text>;
    $[17] = t6;
    $[18] = t7;
  } else {
    t7 = $[18];
  }
  let t8;
  if ($[19] !== toolUseConfirm.description) {
    t8 = <Text dimColor={true}>{toolUseConfirm.description}</Text>;
    $[19] = toolUseConfirm.description;
    $[20] = t8;
  } else {
    t8 = $[20];
  }
  let t9;
  if ($[21] !== t7 || $[22] !== t8) {
    t9 = <Box flexDirection="column" paddingX={2} paddingY={1}>{t7}{t8}</Box>;
    $[21] = t7;
    $[22] = t8;
    $[23] = t9;
  } else {
    t9 = $[23];
  }
  let t10;
  if ($[24] !== toolUseConfirm.permissionResult) {
    t10 = <PermissionRuleExplanation permissionResult={toolUseConfirm.permissionResult} toolType="tool" />;
    $[24] = toolUseConfirm.permissionResult;
    $[25] = t10;
  } else {
    t10 = $[25];
  }
  let t11;
  if ($[26] === Symbol.for("react.memo_cache_sentinel")) {
    t11 = <Text>Do you want to allow Claude to fetch this content?</Text>;
    $[26] = t11;
  } else {
    t11 = $[26];
  }
  let t12;
  if ($[27] !== onChange) {
    t12 = () => onChange("no");
    $[27] = onChange;
    $[28] = t12;
  } else {
    t12 = $[28];
  }
  let t13;
  if ($[29] !== onChange || $[30] !== options || $[31] !== t12) {
    t13 = <Select options={options} onChange={onChange} onCancel={t12} />;
    $[29] = onChange;
    $[30] = options;
    $[31] = t12;
    $[32] = t13;
  } else {
    t13 = $[32];
  }
  let t14;
  if ($[33] !== t10 || $[34] !== t13) {
    t14 = <Box flexDirection="column">{t10}{t11}{t13}</Box>;
    $[33] = t10;
    $[34] = t13;
    $[35] = t14;
  } else {
    t14 = $[35];
  }
  let t15;
  if ($[36] !== t14 || $[37] !== t9 || $[38] !== workerBadge) {
    t15 = <PermissionDialog title="Fetch" workerBadge={workerBadge}>{t9}{t14}</PermissionDialog>;
    $[36] = t14;
    $[37] = t9;
    $[38] = workerBadge;
    $[39] = t15;
  } else {
    t15 = $[39];
  }
  return t15;
}
