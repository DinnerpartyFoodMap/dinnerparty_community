function isRemovedObject(tx, key) {
    return Boolean(tx.one("SELECT 1 FROM OssImageFlag WHERE object_key = ? AND status = 'removed'", [key]));
}

module.exports = { isRemovedObject };
