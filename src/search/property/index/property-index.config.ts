import { Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NodeEnv } from '../../../common/enums/config.enum';
import { PROPERTY_INDEX_NAMES } from '../../core/search.tokens';

export const PROPERTY_INDEX_BASE = 'properties';
export const PROPERTY_INDEX_VERSION = 'v2';

/**
 * Resolved, environment-scoped index identifiers. Several environments share
 * one OpenSearch cluster, so every name carries OPENSEARCH_INDEX_PREFIX —
 * e.g. `prod_properties` -> `prod_properties_v2`. Without it, dev writes
 * leaked into prod search results whose ids don't exist in the prod DB.
 *
 * - `alias`: what readers query; flipping it is how a mapping bump ships.
 * - `name`: the physical, versioned index that writers and setup target.
 */
export interface PropertyIndexNames {
  alias: string;
  name: string;
}

/** OpenSearch index names must be lowercase and can't start with `_`, `-` or `+`. */
const INDEX_PREFIX_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Builds the environment-scoped index names from OPENSEARCH_INDEX_PREFIX.
 * Fails the boot on a missing/invalid prefix, or on `dev` under production,
 * so a misconfigured deploy can't silently read or write another env's index.
 */
export const buildPropertyIndexNames = (
  prefix: string,
  nodeEnv: string | undefined,
): PropertyIndexNames => {
  if (!INDEX_PREFIX_PATTERN.test(prefix)) {
    throw new Error(
      `OPENSEARCH_INDEX_PREFIX "${prefix}" is invalid: use lowercase letters, digits and "-".`,
    );
  }
  if (nodeEnv === NodeEnv.PRODUCTION && prefix === 'dev') {
    throw new Error(
      'OPENSEARCH_INDEX_PREFIX is "dev" while NODE_ENV=production; refusing to share the dev index.',
    );
  }

  const alias = `${prefix}_${PROPERTY_INDEX_BASE}`;
  return { alias, name: `${alias}_${PROPERTY_INDEX_VERSION}` };
};

export const propertyIndexNamesProvider: Provider = {
  provide: PROPERTY_INDEX_NAMES,
  inject: [ConfigService],
  useFactory: (configService: ConfigService): PropertyIndexNames =>
    buildPropertyIndexNames(
      configService.getOrThrow<string>('OPENSEARCH_INDEX_PREFIX'),
      configService.get<string>('NODE_ENV'),
    ),
};

export const PROPERTY_INDEX_DEFINITION = {
  settings: {
    number_of_shards: 1,
    number_of_replicas: 0,
    analysis: {
      analyzer: {
        autocomplete: {
          type: 'custom',
          tokenizer: 'standard',
          filter: ['lowercase', 'edge_ngram_filter'],
        },
      },
      filter: {
        edge_ngram_filter: {
          type: 'edge_ngram',
          min_gram: 2,
          max_gram: 15,
        },
      },
    },
  },
  mappings: {
    properties: {
      id: { type: 'keyword' },
      slug: { type: 'keyword' },
      hostId: { type: 'keyword' },
      status: { type: 'keyword' },

      title: {
        type: 'text',
        analyzer: 'autocomplete',
        search_analyzer: 'standard',
      },
      description: { type: 'text' },

      city: { type: 'keyword', fields: { text: { type: 'text' } } },
      state: { type: 'keyword' },
      country: { type: 'keyword' },
      addressLine1: { type: 'text' },
      location: { type: 'geo_point' },

      propertyType: { type: 'keyword' },

      basePrice: { type: 'float' },
      currency: { type: 'keyword' },
      cleaningFee: { type: 'float' },

      maxGuests: { type: 'integer' },
      bedrooms: { type: 'integer' },
      beds: { type: 'integer' },
      bathrooms: { type: 'float' },

      amenities: { type: 'keyword' },
      amenitySlugs: { type: 'keyword' },

      rating: { type: 'float' },
      totalReviews: { type: 'integer' },

      coverImage: { type: 'keyword', index: false },
      thumbnailUrl: { type: 'keyword', index: false },

      instantBook: { type: 'boolean' },
      minNights: { type: 'integer' },
      maxNights: { type: 'integer' },
      cancellationPolicy: { type: 'keyword' },

      blockedRanges: {
        type: 'nested',
        properties: {
          from: { type: 'date' },
          to: { type: 'date' },
        },
      },

      createdAt: { type: 'date' },
      updatedAt: { type: 'date' },
    },
  },
};
