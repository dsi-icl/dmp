import React, { FunctionComponent, useEffect, useState } from 'react';
import { Progress, Button, Table, List, Modal, Upload, Form, Select, Input, notification, message, Typography, Tooltip } from 'antd';
import { CloudDownloadOutlined, InboxOutlined, NumberOutlined } from '@ant-design/icons';
import { enumConfigType, IStudyConfig, IStudy, enumDataTypes, IStudyFileBlock, enumUserTypes, IUserWithoutToken, deviceTypes } from '@itmat-broker/itmat-types';
import LoadSpinner from '../../../reusable/loadSpinner';
import css from './fileRepo.module.css';
import { trpc } from '../../../../utils/trpc';
import { formatBytes, tableColumnRender } from '../../../../utils/tools';
import { UploadChangeParam } from 'antd/lib/upload';
import { RcFile, UploadFile } from 'antd/lib/upload/interface';
import axios from 'axios';
import dayjs from 'dayjs';
import Highlighter from 'react-highlight-words';
import { ResponsiveLine } from '@nivo/line';
import { ResponsiveBar } from '@nivo/bar';
const { Option } = Select;
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

function retryFileQuery(attempt: number, error: { data?: { httpStatus?: number } | null }) {
    const status = error.data?.httpStatus;
    // The server already retries a scope conflict. Only retry transport and server errors here.
    return attempt < 3 && (!status || status >= 500);
}

export const FileRepositoryTabContent: FunctionComponent<{ study: IStudy }> = ({ study }) => {
    const whoAmI = trpc.user.whoAmI.useQuery();
    const getStudyConfig = trpc.config.getConfig.useQuery({ configType: enumConfigType.STUDYCONFIG, key: study.id, useDefault: true });

    if (whoAmI.isLoading || getStudyConfig.isLoading) {
        return <>
            <div className='page_ariane'>Loading...</div>
            <div className='page_content'>
                <LoadSpinner />
            </div>
        </>;
    }

    if (whoAmI.isError || getStudyConfig.isError) {
        const errorMessage = (
            <div>
                <p>An error occurred:</p>
                {whoAmI.isError && <p>{`whoAmI error: ${whoAmI.error.message}`}</p>}
                {getStudyConfig.isError && <p>{`getStudyConfig error: ${getStudyConfig.error.message}`}</p>}
            </div>
        );

        return <div>{errorMessage}</div>;
    }
    const studyConfig = getStudyConfig.data?.properties as IStudyConfig | undefined;
    return <div className={css['tab_page_wrapper']}>
        <List
            header={
                <div className={css['overview-header']} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <div style={{ display: 'flex', alignItems: 'center' }}>
                        <div className={css['overview-icon']}></div>
                        <div>Description</div>
                    </div>
                </div>
            }
        >
            <List.Item>
                <Typography.Paragraph style={{ whiteSpace: 'pre-line' }}>
                    {study.description}
                </Typography.Paragraph>
            </List.Item>
        </List>
        {
            (studyConfig?.defaultFileBlocks ?? []).map((block, index) => (
                <FileBlock
                    key={JSON.stringify([study.id, whoAmI.data.id, index, block.fieldIds])}
                    user={whoAmI.data}
                    study={study}
                    block={block}
                    showDownloadButton={studyConfig?.showDownloadButton === true}
                />
            ))
        }
    </div >;
};

type UploadProps = { study: IStudy, setIsUploading: (isUploading: boolean) => void, setProgress: (progress: number) => void };

export const UploadFileComponent: FunctionComponent<UploadProps & { disabled: boolean }> = ({ disabled, ...props }) => {
    const [open, setOpen] = useState(false);
    return <>
        <Button disabled={disabled} style={{ backgroundColor: 'powderblue' }} onClick={() => setOpen(true)}>Upload Files</Button>
        {open && !disabled && <UploadDialog {...props} onClose={() => setOpen(false)} />}
    </>;
};

const UploadDialog: FunctionComponent<UploadProps & { onClose: () => void }> = ({ study, onClose, setIsUploading, setProgress }) => {
    const utils = trpc.useUtils();
    const [__unused__api, contextHolder] = notification.useNotification();
    const [fileList, setFileList] = useState<RcFile[]>([]);
    const [fileProperties, setFileProperties] = useState({
        fieldId: ''
    });
    const getCurrentDomain = trpc.domain.getCurrentDomain.useQuery();
    // Match uploadData: published versions through the current one, plus unversioned fields.
    const versions = study.dataVersions.slice(0, study.currentDataVersion + 1).map(version => version.id);
    const getStudyFields = trpc.data.getStudyFields.useQuery({ studyId: study.id, versionId: [...versions, null] });
    const [form] = Form.useForm();

    if (getCurrentDomain.isError || getStudyFields.isError) {
        return <Modal open onCancel={onClose} footer={null}>
            Could not load upload options. <Button onClick={() => {
                if (getCurrentDomain.isError) void getCurrentDomain.refetch();
                if (getStudyFields.isError) void getStudyFields.refetch();
            }}>Retry</Button>
        </Modal>;
    }
    if (!getCurrentDomain.isSuccess || !getStudyFields.isSuccess || getCurrentDomain.fetchStatus !== 'idle' || getStudyFields.fetchStatus !== 'idle') {
        return <Modal open loading onCancel={onClose} footer={null} />;
    }
    const fields = getStudyFields.data.filter(el => el.dataType === enumDataTypes.FILE);
    const selectedField = fields.find(el => el.fieldId === fileProperties.fieldId);

    const handleUploadFile = async (variables: Record<string, string>) => {
        try {
            onClose();
            setIsUploading(true);
            const formData = new FormData();

            // Send the study first so the server can stream directly to its bucket.
            formData.append('fieldId', String(variables.fieldId));
            formData.append('studyId', String(variables.studyId));
            formData.append('properties', JSON.stringify({
                ...variables,
                FileName: fileList[0]?.name || 'unknown'
            }));
            if (fileList.length > 0) {
                formData.append('file', fileList[0]);
            }
            // Axios request
            const response = await axios.post('/trpc/data.uploadStudyFileData', formData, {
                headers: {
                    'Content-Type': 'multipart/form-data'
                },
                onUploadProgress: (progressEvent) => {
                    if (progressEvent.total) {
                        const percentCompleted = Math.round((progressEvent.loaded * 100) / progressEvent.total);
                        setProgress(percentCompleted);
                    }
                }
            });
            if (response?.data?.result?.data?.id) {
                void utils.data.getStudyFilesPage.invalidate({ studyId: study.id });
                setIsUploading(false);
                void message.success('File has been uploaded.');
            }

        } catch (error) {
            // Check if the error is an AxiosError and handle it accordingly
            if (axios.isAxiosError(error)) {
                void message.error(String(JSON.parse(error.request?.response).error.message));
            } else {
                // Handle non-Axios errors
                void message.error('An unexpected error occurred.');
            }
        } finally {
            setIsUploading(false);
            setProgress(0);
        }

    };
    return (<div>
        {contextHolder}
        <Modal
            open
            onCancel={onClose}
            onOk={() => {
                void handleUploadFile({
                    ...form.getFieldsValue(),
                    studyId: study.id
                });
            }}
        >
            <Upload.Dragger
                key={fileList.length}
                multiple={false}
                showUploadList={true}
                beforeUpload={async () => {
                    return false;
                }}
                onChange={(info: UploadChangeParam<UploadFile>) => {
                    // Filter out any items that do not have originFileObj
                    const validFiles: RcFile[] = info.fileList
                        .map(item => item.originFileObj)
                        .filter((file): file is RcFile => !!file);
                    // We set a special case for IDEA-FAST project because the validator could not be merged into the new rules
                    if (getCurrentDomain.data?.name === 'IDEA-FAST' && study.description?.startsWith('IDEA-FAST')) {
                        try {
                            if (validFiles.length !== 1) {
                                return;
                            }
                            const fileName = validFiles[0].name;
                            const matcher = /(.{1})(.{6})-(.{3})(.{6})-(\d{8})-(\d{8})\.(.*)/;
                            const particules = fileName.match(matcher);
                            const properties: Record<string, string | number> = {};
                            if (!particules) {
                                return;
                            }
                            if (particules?.length === 8) {
                                properties.subjectId = `${particules[1].toUpperCase()}${particules[2].toUpperCase()}`;
                                properties.deviceId = `${particules[3].toUpperCase()}${particules[4].toUpperCase()}`;
                                const startDate = dayjs(particules[5], 'YYYYMMDD');
                                const endDate = dayjs(particules[6], 'YYYYMMDD');
                                if (startDate.isSame(endDate) || startDate.isBefore(endDate)) {
                                    if (startDate.isValid())
                                        properties.startDate = startDate.format('YYYYMMDD');
                                    if (endDate.isValid() && (endDate.isSame(dayjs()) || endDate.isBefore(dayjs())))
                                        properties.endDate = endDate.format('YYYYMMDD');
                                }
                            }
                            const fieldId = `Device_${deviceTypes[particules[3]].replace(/ /g, '_')}`;
                            form.setFieldsValue({
                                fieldId: fieldId,
                                subjectId: properties.subjectId,
                                deviceId: properties.deviceId,
                                startDate: properties.startDate,
                                endDate: properties.endDate
                            });
                            setFileProperties({
                                fieldId: fieldId
                            });
                        } catch {
                            void message.error('Failed to upload file. Please check the file name format.');
                        }
                    }
                    setFileList(validFiles);
                }}
                onRemove={() => setFileList([])}
            >
                <p className="ant-upload-drag-icon">
                    <InboxOutlined style={{ color: '#009688', fontSize: 48 }} />
                </p>
                <p className="ant-upload-text" style={{ fontSize: 16, color: '#444' }}>
                    Drag files here or click to select files
                </p>
            </Upload.Dragger>
            <Form
                form={form}
                layout='horizontal'
            >
                <Form.Item
                    name="fieldId"
                    label="File Category"
                    rules={[{ required: true }]}
                    labelCol={{ span: 8 }}
                    wrapperCol={{ span: 16 }}
                >
                    <Select
                        placeholder='Select a file category'
                        allowClear
                        onChange={(value) => setFileProperties({ fieldId: value })}
                        filterOption={(input: string, option?: { label: string; value: string }) =>
                            (option?.label ?? '').toLowerCase().includes(input.toLowerCase())}
                        showSearch
                    >
                        {fields.map(el => <Option key={el.fieldId} value={el.fieldId} label={el.fieldId}>{el.fieldName}</Option>)}
                    </Select>
                </Form.Item>
                {
                    (selectedField && selectedField.properties) ? selectedField.properties.filter(el => el.name !== 'FileName').map(el =>
                        <Form.Item
                            key={el.name}
                            name={el.name}
                            label={el.name}
                            rules={[{ required: el.required }]}
                            labelCol={{ span: 8 }}
                            wrapperCol={{ span: 16 }}
                        >
                            <Input />
                        </Form.Item>
                    )
                        : null
                }
            </Form>
        </Modal>
    </div >);
};

export const FileBlock: FunctionComponent<{ user: IUserWithoutToken, study: IStudy, block: IStudyFileBlock, showDownloadButton: boolean }> = ({ user, study, block, showDownloadButton }) => {
    const [isUploading, setIsUploading] = useState(false);
    const utils = trpc.useUtils();
    const [progress, setProgress] = useState(0);
    const [input, setInput] = useState('');
    const [search, setSearch] = useState('');
    const [page, setPage] = useState(1);
    const [limit, setLimit] = useState(20);
    const [sort, setSort] = useState<{ key: string; descending: boolean }>();
    const [isModalOn, setIsModalOn] = useState(false);

    useEffect(() => {
        if (input === search) return;
        const timer = setTimeout(() => {
            setSearch(input);
            setPage(1);
        }, 300);
        return () => clearTimeout(timer);
    }, [input, search]);

    const scope = { studyId: study.id, fieldIds: block.fieldIds, search, timeZone };
    const property = block.defaultFileColumns.find(column => `property:${column.property}` === sort?.key);
    const key = sort?.key;
    const files = trpc.data.getStudyFilesPage.useQuery({
        ...scope, skip: (page - 1) * limit, limit,
        sortBy: property ? 'property' : key === 'fileName' || key === 'fileSize' || key === 'uploadedTime' ? key : undefined,
        property: property?.property, propertyType: property?.type, descending: sort?.descending
    }, {
        retry: retryFileQuery,
        onSuccess: ({ total }) => {
            const lastPage = Math.max(1, Math.ceil(total / limit));
            if (page > lastPage) setPage(lastPage);
        }
    });
    const stats = trpc.data.getStudyFilesPage.useQuery({
        ...scope, statistics: true, skip: 0, limit: 1
    }, {
        enabled: isModalOn,
        retry: retryFileQuery,
        onError: error => {
            // Statistics can be the first request to discover that access has changed.
            if (error.data?.httpStatus && error.data.httpStatus < 500 && error.data.httpStatus !== 409) {
                void files.refetch();
            }
        }
    });
    const deleteFile = trpc.data.deleteFile.useMutation({
        onSuccess: () => {
            void utils.data.getStudyFilesPage.invalidate({ studyId: study.id });
            void message.success('File has been deleted.');
        },
        onError: () => {
            void message.error('Failed to delete file.');
        }
    });

    const columns = generateTableColumns(block, search, showDownloadButton);
    if (user.type === enumUserTypes.ADMIN) {
        columns.push({
            title: '',
            dataIndex: 'delete',
            key: 'delete',
            render: (__unused__value, record) => {
                return <Button danger onClick={() => deleteFile.mutate({ studyId: study.id, fileId: record.id })}>Delete</Button>;
            }
        });
    }

    // React Query retains the last successful response even when a permission check fails.
    const filePage = files.isSuccess && files.fetchStatus === 'idle' ? files.data : undefined;
    const statistics = isModalOn && filePage && stats.isSuccess && stats.fetchStatus === 'idle' ? stats.data : undefined;
    const uploaders = (statistics?.byUser ?? []).map(({ userFullName, files }) => ({
        user: userFullName.split(' ').map(el => (el[0] ?? '').toUpperCase()).join(''),
        userFullName,
        files
    })).sort((a, b) => a.user.localeCompare(b.user));

    return <List
        header={
            <div className={css['overview-header']} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center' }}>
                    <div className={css['overview-icon']}></div>
                    <div>{block.title}</div>
                </div>
                <div>
                    <UploadFileComponent study={study} disabled={!filePage} setIsUploading={setIsUploading} setProgress={setProgress} />
                </div>
            </div>
        }
    >
        <List.Item>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
                <div style={{ width: '50%' }}>
                    <Input
                        value={input}
                        placeholder="Search"
                        onChange={(e) => setInput(e.target.value)}
                    />
                </div>
                <div style={{ width: '20%', textAlign: 'right' }}>
                    {
                        isUploading ? (
                            <div
                                style={{
                                    position: 'absolute',
                                    top: '2%',
                                    right: '25%',
                                    display: 'flex',
                                    alignItems: 'center',
                                    transform: 'translate(-50%, -50%)'
                                }}
                            >
                                <Progress type='circle' size={60} percent={Math.min(progress, 99)} />
                                <span style={{ fontSize: '20px', fontWeight: 'bold', color: 'black', marginRight: '20px' }}>{progress >= 99 ? 'Finishing' : 'Uploading'}</span>
                            </div>
                        ) : null
                    }
                </div>
                <div style={{ width: '30%', textAlign: 'right' }}>
                    <span style={{ fontSize: '16px', fontWeight: 'bold', color: 'black', marginRight: '20px' }}>
                        Files: {filePage?.total ?? '—'}
                    </span>
                    <span style={{ fontSize: '16px', fontWeight: 'bold', color: 'black', marginRight: '20px' }}>
                        Size: {filePage ? formatBytes(filePage.totalSize) : '—'}
                    </span>
                    <Button disabled={!filePage || input !== search} onClick={() => setIsModalOn(true)}>Statistics</Button>
                </div>
            </div>
            <Modal
                open={isModalOn}
                loading={files.fetchStatus !== 'idle' || stats.fetchStatus !== 'idle'}
                onCancel={() => setIsModalOn(false)}
                footer={null}
                width='80%'
            >
                {statistics ? <>
                    <h2>Progress by Month</h2>
                    <div style={{ height: '300px' }}>
                        <ResponsiveLine
                            data={[{ id: 'Month', color: 'hsl(127, 70%, 50%)', data: statistics.byMonth }]}
                            margin={{ top: 50, right: 110, bottom: 50, left: 60 }}
                            xScale={{ type: 'point' }}
                            yScale={{
                                type: 'linear',
                                min: 'auto',
                                max: 'auto',
                                stacked: true,
                                reverse: false
                            }}
                            yFormat=" >-.2f"
                            axisTop={null}
                            axisRight={null}
                            axisBottom={{
                                tickSize: 5,
                                tickPadding: 5,
                                tickRotation: 0,
                                legend: 'Month',
                                legendOffset: 36,
                                legendPosition: 'middle',
                                truncateTickAt: 0
                            }}
                            axisLeft={{
                                tickSize: 5,
                                tickPadding: 5,
                                tickRotation: 0,
                                legend: 'Files Uploaded',
                                legendOffset: -40,
                                legendPosition: 'middle',
                                truncateTickAt: 0
                            }}
                            pointSize={10}
                            pointColor={{ theme: 'background' }}
                            pointBorderWidth={2}
                            pointBorderColor={{ from: 'serieColor' }}
                            pointLabel="data.yFormatted"
                            pointLabelYOffset={-12}
                            enableTouchCrosshair={true}
                            useMesh={true}
                            legends={[
                                {
                                    anchor: 'bottom-right',
                                    direction: 'column',
                                    justify: false,
                                    translateX: 100,
                                    translateY: 0,
                                    itemsSpacing: 0,
                                    itemDirection: 'left-to-right',
                                    itemWidth: 80,
                                    itemHeight: 20,
                                    itemOpacity: 0.75,
                                    symbolSize: 12,
                                    symbolShape: 'circle',
                                    symbolBorderColor: 'rgba(0, 0, 0, .5)',
                                    effects: [
                                        {
                                            on: 'hover',
                                            style: {
                                                itemBackground: 'rgba(0, 0, 0, .03)',
                                                itemOpacity: 1
                                            }
                                        }
                                    ]
                                }
                            ]}
                        />
                    </div>
                    <h2>Progress by Uploaders</h2>
                    <div style={{ height: '400px' }}>
                        <ResponsiveBar
                            data={uploaders}
                            keys={[
                                'files'
                            ]}
                            indexBy="user"
                            margin={{ top: 50, right: 130, bottom: 50, left: 60 }}
                            padding={0.3}
                            valueScale={{ type: 'linear' }}
                            indexScale={{ type: 'band', round: true }}
                            colors={{ scheme: 'nivo' }}
                            defs={[
                                {
                                    id: 'dots',
                                    type: 'patternDots',
                                    background: 'inherit',
                                    color: '#38bcb2',
                                    size: 4,
                                    padding: 1,
                                    stagger: true
                                },
                                {
                                    id: 'lines',
                                    type: 'patternLines',
                                    background: 'inherit',
                                    color: '#eed312',
                                    rotation: -45,
                                    lineWidth: 6,
                                    spacing: 10
                                }
                            ]}
                            fill={[
                                {
                                    match: {
                                        id: 'fries'
                                    },
                                    id: 'dots'
                                },
                                {
                                    match: {
                                        id: 'sandwich'
                                    },
                                    id: 'lines'
                                }
                            ]}
                            borderColor={{
                                from: 'color',
                                modifiers: [
                                    [
                                        'darker',
                                        1.6
                                    ]
                                ]
                            }}
                            axisTop={null}
                            axisRight={null}
                            axisBottom={(() => {
                                return {
                                    tickSize: 10,
                                    tickPadding: 0,
                                    tickRotation: -90,
                                    legend: 'User',
                                    legendPosition: 'middle',
                                    legendOffset: 32,
                                    truncateTickAt: 0
                                };
                            })()}
                            axisLeft={{
                                tickSize: 5,
                                tickPadding: 5,
                                tickRotation: 0,
                                legend: 'Files',
                                legendPosition: 'middle',
                                legendOffset: -40,
                                truncateTickAt: 0
                            }}
                            labelSkipWidth={12}
                            labelSkipHeight={12}
                            labelTextColor={{
                                from: 'color',
                                modifiers: [
                                    [
                                        'darker',
                                        1.6
                                    ]
                                ]
                            }}
                            legends={[
                                {
                                    dataFrom: 'keys',
                                    anchor: 'bottom-right',
                                    direction: 'column',
                                    justify: false,
                                    translateX: 120,
                                    translateY: 0,
                                    itemsSpacing: 2,
                                    itemWidth: 100,
                                    itemHeight: 20,
                                    itemDirection: 'left-to-right',
                                    itemOpacity: 0.85,
                                    symbolSize: 20,
                                    effects: [
                                        {
                                            on: 'hover',
                                            style: {
                                                itemOpacity: 1
                                            }
                                        }
                                    ]
                                }
                            ]}
                            tooltip={(d) => `${d.data.userFullName}: ${d.data.files} files`}
                            role="application"
                            ariaLabel="Nivo bar chart demo"
                            barAriaLabel={e => e.id + ': ' + e.formattedValue + ' in country: ' + e.indexValue}
                        />
                    </div><br />
                    <h2>Statistics by Group</h2>
                    <div>
                        <Select
                            placeholder='Select the grouping keys in order'
                            style={{ width: '100%' }}
                            mode='multiple'
                        >
                            {
                                block.defaultFileColumns.map(el => (
                                    <Option key={el.property} value={el.property}>{el.title}</Option>
                                ))
                            }
                        </Select>
                    </div>
                </> : (files.isError || stats.isError) && <p>Failed to load file statistics.</p>}
            </Modal>
        </List.Item>
        <List.Item>
            <div style={{ fontSize: '20px', width: '100%' }}>
                <Table
                    columns={columns}
                    expandable={{ showExpandColumn: false }}
                    rowKey="id"
                    loading={files.isFetching}
                    locale={files.isError ? { emptyText: 'Failed to load files.' } : undefined}
                    dataSource={filePage?.files ?? []}
                    pagination={{ current: page, pageSize: limit, pageSizeOptions: [10, 20, 50, 100], total: filePage?.total ?? 0 }}
                    onChange={({ current, pageSize }, __unused__filters, sorter, { action }) => {
                        const column = Array.isArray(sorter) ? sorter[0] : sorter;
                        if (action === 'sort') {
                            setSort(column.order ? { key: String(column.columnKey), descending: column.order === 'descend' } : undefined);
                        }
                        setLimit(pageSize ?? limit);
                        setPage(action === 'sort' || pageSize !== limit ? 1 : current ?? 1);
                    }}
                />
            </div>
        </List.Item>
    </List>;
};

type CustomColumnType = {
    title: React.ReactNode;
    dataIndex: string;
    key: string;
    sorter?: boolean;
    render?: (value, record) => React.ReactNode;
};

function generateTableColumns(block: IStudyFileBlock, searchedKeyword: string | undefined, showDownloadButton: boolean) {
    const columns: CustomColumnType[] = [{
        title: 'File Name',
        dataIndex: 'fileName',
        key: 'fileName',
        sorter: true,
        render: (__unused__value, record) => {
            if (searchedKeyword)
                return <Highlighter autoEscape searchWords={[searchedKeyword]} textToHighlight={record.fileName} highlightStyle={{
                    backgroundColor: '#FFC733',
                    padding: 0
                }} />;
            else
                return record.fileName;
        }
    }, {
        title: 'File Size',
        dataIndex: 'fileSize',
        key: 'fileSize',
        sorter: true,
        render: (__unused__value, record) => {
            return formatBytes(record.fileSize);
        }
    }, {
        title: 'Uploaded Time',
        dataIndex: 'uploadedTime',
        key: 'uploadedTime',
        sorter: true,
        render: (__unused__value, record) => {
            return record.life?.createdTime == null ? 'NA' : new Date(record.life.createdTime).toLocaleDateString();
        }
    }, {
        title: 'Uploaded By',
        dataIndex: 'uploadedBy',
        key: 'uploadedBy',
        render: (__unused__value, record) => {
            const uploader = record.life?.createdUser ?? 'Unknown User';
            if (searchedKeyword)
                return <Highlighter autoEscape searchWords={[searchedKeyword]} textToHighlight={uploader} highlightStyle={{
                    backgroundColor: '#FFC733',
                    padding: 0
                }} />;
            else
                return uploader;
        }
    }];
    for (const bcolumn of block.defaultFileColumns) {
        columns.push({
            title: <span style={{ color: 'black' }}>{bcolumn.title}</span>,
            dataIndex: bcolumn.property,
            key: `property:${bcolumn.property}`,
            sorter: true,
            render: (__unused__value, record) => {
                const formattedText = record.properties ? String(tableColumnRender(record, bcolumn)) : 'NA';
                if (searchedKeyword)
                    return <Highlighter autoEscape searchWords={[searchedKeyword]} textToHighlight={formattedText} highlightStyle={{
                        backgroundColor: '#FFC733',
                        padding: 0
                    }} />;
                else
                    return formattedText;
            }
        });
    }
    columns.push({
        title: '',
        dataIndex: 'hash',
        render: (__unused__value, record) => (
            <Tooltip title={record.hash} placement='bottomRight' >
                <Button type='link' icon={<NumberOutlined />}></Button>
            </Tooltip>
        ),
        // width: '8rem',
        key: 'hash'
    });
    if (showDownloadButton) {
        columns.push({
            title: '',
            dataIndex: 'download',
            key: 'download',
            render: (__unused__value, record) => {
                return <Button
                    icon={<CloudDownloadOutlined />}
                    download={`${record.fileName}`}
                    href={`/file/${record.id}`}>
                    Download
                </Button>;
            }
        });
    }

    return columns;
}

