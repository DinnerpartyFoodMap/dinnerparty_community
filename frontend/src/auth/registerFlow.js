// 移动端分步注册的页序，网页（RegisterSteps.jsx）和 iOS 原生页（NativeAuthPlugin.swift）相同。
export const REGISTER_STEPS = Object.freeze(['group', 'name', 'qq', 'phone', 'password']);

const FIELD_STEP = Object.freeze({
    username: 'name', qq: 'qq', code: 'qq', phone: 'phone', phoneCode: 'phone', password: 'password', confirmPassword: 'password'
});

/** 提交失败时该回到哪一页改：几个字段都错时取最前面的一页；不对应任何字段时留在原页 */
export function stepForFields(fields, current) {
    const indexes = (fields || []).map((field) => REGISTER_STEPS.indexOf(FIELD_STEP[field])).filter((index) => index >= 0);
    return indexes.length ? REGISTER_STEPS[Math.min(...indexes)] : current;
}
