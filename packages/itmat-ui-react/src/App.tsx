import { FunctionComponent } from 'react';
import { Helmet } from 'react-helmet-async';
import { enumConfigType, ISystemConfig } from '@itmat-broker/itmat-types';
import Providers from './Providers';
import Fence from './Fence';
import { trpc } from './utils/trpc';

const PageHead: FunctionComponent = () => {
    const { data } = trpc.config.getConfig.useQuery({
        configType: enumConfigType.SYSTEMCONFIG,
        key: null,
        useDefault: true
    });
    const logoLink = (data?.properties as ISystemConfig | undefined)?.logoLink?.trim();

    return <Helmet>
        <title>{process.env.REACT_APP_NAME ?? 'Data Management Portal'}</title>
        {logoLink && <link rel="icon" href={logoLink} />}
    </Helmet>;
};

export const App: FunctionComponent = () => {
    return <Providers>
        <PageHead />
        <Fence />
    </Providers>;
};

export default App;
