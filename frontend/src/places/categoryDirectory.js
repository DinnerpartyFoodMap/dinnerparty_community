// 分类目录（GET /categories，只有公开标签）整个页面只读一次：地图筛选、地点列表与 iOS 原生地点表单共用。读取失败时下次重新请求。
// 已并入的旧标签（GET /categories/aliases）同样只读一次，筛选面板搜到旧词时提示它并入了哪个标签。
import { fetchCategories, fetchCategoryAliases } from '../api/client';

let categoriesPromise = null;
let loadedCategories = null;
let aliasesPromise = null;

export function loadCategoryDirectory(backendUrl) {
    if (!categoriesPromise) {
        categoriesPromise = fetchCategories(backendUrl)
            .then((list) => {
                loadedCategories = list.filter((item) => item && item.name);
                return loadedCategories;
            })
            .catch((error) => {
                categoriesPromise = null;
                throw error;
            });
    }
    return categoriesPromise;
}

/** 已经读到的目录（还没读到时为 null）：打开面板时直接用，不等网络 */
export function peekCategoryDirectory() {
    return loadedCategories;
}

/** 添加地点后目录可能多了新分类：下次读取时重新请求（读到之前仍可先用旧目录） */
export function invalidateCategoryDirectory() {
    categoriesPromise = null;
}

/** 已并入的旧标签 [{ name, target }]；读取失败时返回空数组，下次再请求 */
export function loadCategoryAliases(backendUrl) {
    if (!aliasesPromise) {
        aliasesPromise = fetchCategoryAliases(backendUrl).catch(() => {
            aliasesPromise = null;
            return [];
        });
    }
    return aliasesPromise;
}
