const { createJourneyAlgorithmFixture } = require('./journeyAlgorithmFixture');

// These bot tests contain no ratings. Supply the empty summaries through the
// same HTTP contract the application uses for live ratings computation.
async function startQQBotNumericFixture() {
    const fixture = await createJourneyAlgorithmFixture({
        handlers: {
            ratingsummary: (input) => ({
                ...Object.fromEntries(['contract_version', 'dataset_id', 'snapshot_id', 'input_revision', 'as_of_ms']
                    .map((key) => [key, input[key]])),
                summaries: (input.place_ids || []).map((place_id) => ({
                    place_id, count: 0, average: null, tier: null, distribution: { 1: 0, 2: 0, 3: 0, 4: 0 }
                }))
            })
        }
    });
    process.env.NUMERIC_ALGORITHM_SERVICE_URL = fixture.url;
    process.env.NUMERIC_ALGORITHM_SERVICE_TOKEN = fixture.token;
    return fixture;
}

module.exports = { startQQBotNumericFixture };
