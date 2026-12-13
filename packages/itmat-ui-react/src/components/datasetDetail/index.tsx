import { FunctionComponent } from 'react';
import { generatePath, NavLink, Route, Routes, useParams, Navigate } from 'react-router-dom';
import { enumUserTypes } from '@itmat-broker/itmat-types';
import LoadSpinner from '../reusable/loadSpinner';
import css from './projectPage.module.css';
import { DashboardTabContent, AdminTabContent } from './tabContent';
import { FileRepositoryTabContent } from './tabContent/files/fileTab';
import { trpc } from '../../utils/trpc';
import { ConfigTabContent } from './tabContent/config/configTab';

export const DatasetDetailPage: FunctionComponent = () => {
    const { studyId } = useParams();
    if (!studyId)
        return <LoadSpinner />;
    const datasetPath = generatePath('/datasets/:studyId', { studyId });
    const getStudy = trpc.study.getStudies.useQuery({ studyId });
    const whoAmI = trpc.user.whoAmI.useQuery();

    if (getStudy.isLoading) {
        return <LoadSpinner />;
    }
    if (getStudy.isError || whoAmI.isError) {
        return <>
            An error occured.
        </>;
    }
    if (getStudy.data.length === 0) {
        return <p>There is no dataset or you have not been granted access to any. Please contact your data custodian.</p>;
    }
    return <div className={css.page_container}>
        <div className={css.ariane}>
            <h2>{getStudy.data[0].name.toUpperCase()}</h2>
            <div className={css.tabs}>
                {
                    whoAmI.isLoading ? <LoadSpinner /> :
                        whoAmI.data?.type === enumUserTypes.ADMIN ? (
                            <>
                                <NavLink to={`${datasetPath}/config`} className={({ isActive }) => isActive ? css.active : undefined}>CONFIG</NavLink>
                                <NavLink to={`${datasetPath}/dashboard`} className={({ isActive }) => isActive ? css.active : undefined}>DASHBOARD</NavLink>
                                <NavLink to={`${datasetPath}/files`} className={({ isActive }) => isActive ? css.active : undefined}>FILES REPOSITORY</NavLink>
                                <NavLink to={`${datasetPath}/admin`} className={({ isActive }) => isActive ? css.active : undefined}>ADMINISTRATION</NavLink>
                            </>
                        ) : (
                            <NavLink to={`${datasetPath}/files`} className={({ isActive }) => isActive ? css.active : undefined}>FILES REPOSITORY</NavLink>
                        )
                }
            </div >
        </div >
        <div className={css.content}>
            <Routes>
                <Route path='config' element={<ConfigTabContent study={getStudy.data[0]} />} />
                <Route path='dashboard' element={<DashboardTabContent study={getStudy.data[0]} />} />
                <Route path='files' element={<FileRepositoryTabContent study={getStudy.data[0]} />} />
                <Route path='admin' element={<AdminTabContent />} />
                <Route path='*' element={<Navigate to={`${datasetPath}/dashboard`} />} />
            </Routes>
        </div >
    </div >;

};
