'use strict';

// Place route tests exercise SQLite integration without the private rating service.
function useLocalRatingSummaries() {
    const client = require('../../infrastructure/numericAlgorithmClient');
    client.capabilities = async () => null;
    client.configuration = () => null;
    client.compute = async (operation, input) => {
        if (operation !== 'ratingsummary') throw client.failure();
        const ratings = input.ratings || [];
        return { summaries: (input.place_ids || []).map((placeId) => {
            const scores = ratings.filter((row) => row.place_id === placeId && !row.is_banned).map((row) => row.score);
            const distribution = { 1: 0, 2: 0, 3: 0, 4: 0 };
            for (const score of scores) distribution[score] += 1;
            const average = scores.length ? scores.reduce((sum, score) => sum + score, 0) / scores.length : null;
            return { place_id: placeId, count: scores.length, average, tier: average === null ? null : Math.round(average), distribution };
        }) };
    };
}

module.exports = { useLocalRatingSummaries };
