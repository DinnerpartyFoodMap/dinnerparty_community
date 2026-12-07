'use strict';

const { db } = require('../../../infrastructure/database');
const { blockedUserIds } = require('../../accounts/services/userRelations');
const { dinnerDetail } = require('../../community/services/dinnerEvents');
const { commentsForPlace } = require('../../community/services/residentComments');
const { publicJourney } = require('../../journeys/services/journeyPublication');
const { isInAmapChinaRegion } = require('../../maps/services/chinaRegion');
const { canViewPlace } = require('../../places/services/placeVisibility');

function placeSource({ id, fields }, viewer) {
    const place = db._raw.prepare('SELECT id, creator_id, moderation_status, description, longitude, latitude FROM Place WHERE id = ?').get(id);
    if (!canViewPlace(place, viewer) || (place.creator_id != null && blockedUserIds(viewer?.id).has(String(place.creator_id)))) return null;
    const texts = new Map();
    if (fields.includes('description')) texts.set('description', place.description);
    if (fields.includes('comments')) {
        for (const comment of commentsForPlace(id, viewer?.id)) texts.set('comment:' + comment.id, comment.content);
    }
    return { texts, inChina: isInAmapChinaRegion(place.longitude, place.latitude) };
}

function dinnerSource({ id, key }, viewer) {
    const dinner = dinnerDetail(db._raw, id, viewer, [key]);
    if (!dinner) return null;
    const texts = new Map([['title', dinner.title], ['description', dinner.description]]);
    for (const member of dinner.members) {
        for (const comment of member.proposal?.comments || []) texts.set('comment:' + comment.id, comment.content);
    }
    return { texts };
}

function diarySource({ id }) {
    let diary;
    try {
        diary = publicJourney(id);
    } catch (error) {
        if (error.status === 404) return null;
        throw error;
    }
    const texts = new Map([['title', diary.title], ['summary', diary.summary], ['text', diary.text]]);
    for (const stop of diary.stops) {
        (stop.excerpt || []).forEach((excerpt, index) => texts.set('stop:' + stop.id + ':' + index, excerpt?.text));
    }
    return { texts };
}

const readers = { place: placeSource, dinner: dinnerSource, diary: diarySource };

function readSource(request, viewer) {
    return readers[request.kind](request, viewer);
}

module.exports = { readSource };
