import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ISearchProvider } from '../../core/interfaces/search-provider.interface';
import {
  PROPERTY_INDEX_NAMES,
  SEARCH_PROVIDER,
} from '../../core/search.tokens';
import {
  PROPERTY_INDEX_DEFINITION,
  PropertyIndexNames,
} from './property-index.config';

/**
 * Mappings are immutable in OpenSearch once a field type is set, so the
 * document shape is versioned behind an alias (`<prefix>_properties` -> `<prefix>_properties_v2`)
 * rather than mutating a fixed index name in place. Bumping
 * PROPERTY_INDEX_VERSION and re-running a backfill is how a future mapping
 * change ships, with the alias flip being the only thing consumers see.
 */
@Injectable()
export class PropertyIndexSetupService implements OnModuleInit {
  private readonly logger = new Logger(PropertyIndexSetupService.name);

  constructor(
    @Inject(SEARCH_PROVIDER) private readonly searchProvider: ISearchProvider,
    @Inject(PROPERTY_INDEX_NAMES)
    private readonly indexNames: PropertyIndexNames,
  ) {}

  onModuleInit(): void {
    // Fire-and-forget, same reasoning as OpenSearchAdapter.onModuleInit: this
    // rides three sequential round-trips to the remote OpenSearch cluster and
    // must not gate app.listen(). Errors are already caught and logged below.
    void this.setup();
  }

  private async setup(): Promise<void> {
    const { alias, name } = this.indexNames;
    try {
      const exists = await this.searchProvider.indexExists(name);
      if (!exists) {
        await this.searchProvider.createIndex(name, PROPERTY_INDEX_DEFINITION);
        this.logger.log(`Created index "${name}".`);
      }

      const aliasTargets = await this.searchProvider.getAliasTargets(alias);
      if (!aliasTargets.includes(name)) {
        await this.searchProvider.putAlias(name, alias);
        this.logger.log(`Alias "${alias}" now points at "${name}".`);
      }
    } catch (error: any) {
      this.logger.error('[ERROR]: Indexing setup failed', error.message);
    }
  }
}
