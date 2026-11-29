import { withTheme } from '@rjsf/core';
import type { ThemeProps } from '@rjsf/core';
import {
  TranslatableString,
  ariaDescribedByIds,
  buttonId,
  enumOptionSelectedValue,
  enumOptionsDeselectValue,
  enumOptionsIsSelected,
  enumOptionsSelectValue,
  enumOptionValueDecoder,
  enumOptionValueEncoder,
  errorId,
  getInputProps,
  getOptionValueFormat,
  getSubmitButtonOptions,
  getTemplate,
  getUiOptions,
  helpId,
  labelValue,
  optionId,
  schemaRequiresTrueValue,
} from '@rjsf/utils';
import type {
  ArrayFieldItemTemplateProps,
  ArrayFieldTemplateProps,
  BaseInputTemplateProps,
  DescriptionFieldProps,
  FieldErrorProps,
  FieldHelpProps,
  FieldTemplateProps,
  IconButtonProps,
  SubmitButtonProps,
  TitleFieldProps,
  WidgetProps,
} from '@rjsf/utils';
import { ArrowDownIcon, ArrowUpIcon, CopyIcon, PlusIcon, XIcon } from 'lucide-react';
import type { ChangeEvent, FocusEvent, ReactNode } from 'react';

import { cn } from './lib/utils.js';
import { Button } from './ui/button.js';
import { Checkbox } from './ui/checkbox.js';
import { Input } from './ui/input.js';
import { Label } from './ui/label.js';
import { NativeSelect, NativeSelectOption } from './ui/native-select.js';
import { Textarea } from './ui/textarea.js';

// The theme of react-jsonschema-form for the console. Each template and widget renders
// a shadcn/ui component from `ui/`. The form shows each label, description and error
// as text, so no HTML from a schema can run.

/** The ID of the label that `FieldTemplate` shows. A checkbox group names itself with this label. */
function labelId(id: string): string {
  return `${id}__label`;
}

function FieldTemplate(props: FieldTemplateProps) {
  const { id, label, children, errors, help, description, hidden, required, displayLabel, registry, uiSchema } = props;
  const uiOptions = getUiOptions(uiSchema);
  const WrapIfAdditionalTemplate = getTemplate('WrapIfAdditionalTemplate', registry, uiOptions);
  if (hidden) return <div className="hidden">{children}</div>;
  const isCheckbox = uiOptions.widget === 'checkbox' || props.schema.type === 'boolean';
  return (
    <WrapIfAdditionalTemplate {...props}>
      <div className="mb-4 grid gap-2">
        {displayLabel && !isCheckbox && label && (
          <Label id={labelId(id)} htmlFor={id}>
            {label}
            {required && <span aria-hidden="true">*</span>}
          </Label>
        )}
        {displayLabel && description ? description : null}
        {children}
        {errors}
        {help}
      </div>
    </WrapIfAdditionalTemplate>
  );
}

function TitleFieldTemplate({ id, title, required }: TitleFieldProps) {
  return (
    <legend id={id} className="mb-2 text-base font-semibold">
      {title}
      {required && <span aria-hidden="true">*</span>}
    </legend>
  );
}

function DescriptionFieldTemplate({ id, description }: DescriptionFieldProps) {
  if (!description) return null;
  return (
    <div id={id} className="text-sm text-muted-foreground">
      {description}
    </div>
  );
}

function FieldErrorTemplate({ errors = [], fieldPathId }: FieldErrorProps) {
  const shown = errors.filter((error) => !!error);
  if (shown.length === 0) return null;
  return (
    <ul id={errorId(fieldPathId)} className="text-sm text-destructive">
      {shown.map((error, index) => (
        <li key={index}>{error}</li>
      ))}
    </ul>
  );
}

function FieldHelpTemplate({ help, fieldPathId }: FieldHelpProps) {
  if (!help) return null;
  return (
    <div id={helpId(fieldPathId)} className="text-sm text-muted-foreground">
      {help}
    </div>
  );
}

/**
 * A list of values: a fieldset with the title as its legend, one row for each item and
 * an add button. Each row puts the buttons of the item to the right of its field.
 */
function ArrayFieldTemplate(props: ArrayFieldTemplateProps) {
  const { canAdd, className, disabled, fieldPathId, uiSchema, items, optionalDataControl, onAddClick, readonly, registry, required, schema, title } =
    props;
  const uiOptions = getUiOptions(uiSchema);
  const ArrayFieldDescriptionTemplate = getTemplate('ArrayFieldDescriptionTemplate', registry, uiOptions);
  const ArrayFieldTitleTemplate = getTemplate('ArrayFieldTitleTemplate', registry, uiOptions);
  const { AddButton } = registry.templates.ButtonTemplates;
  const editable = !readonly && !disabled;
  return (
    <fieldset data-slot="array-field" className={cn('mb-4 grid gap-2 rounded-lg border p-4', className)} id={fieldPathId.$id}>
      <ArrayFieldTitleTemplate
        fieldPathId={fieldPathId}
        title={uiOptions.title || title}
        required={required}
        schema={schema}
        uiSchema={uiSchema}
        registry={registry}
        optionalDataControl={editable ? optionalDataControl : undefined}
      />
      <ArrayFieldDescriptionTemplate
        fieldPathId={fieldPathId}
        description={uiOptions.description || schema.description}
        schema={schema}
        uiSchema={uiSchema}
        registry={registry}
      />
      {!editable ? optionalDataControl : undefined}
      <div className="grid gap-2">{items}</div>
      {canAdd && (
        <div>
          <AddButton
            id={buttonId(fieldPathId, 'add')}
            className="rjsf-array-item-add"
            onClick={onAddClick}
            disabled={disabled || readonly}
            uiSchema={uiSchema}
            registry={registry}
          />
        </div>
      )}
    </fieldset>
  );
}

function ArrayFieldItemTemplate(props: ArrayFieldItemTemplateProps) {
  const { children, buttonsProps, displayLabel, hasToolbar, registry, uiSchema } = props;
  const ArrayFieldItemButtonsTemplate = getTemplate('ArrayFieldItemButtonsTemplate', registry, getUiOptions(uiSchema));
  return (
    <div data-slot="array-item" className="flex items-start gap-2">
      <div className="min-w-0 flex-1">{children}</div>
      {hasToolbar && (
        // A label above the field is 1.375rem high, with its gap. The buttons move down by the same height.
        <div className={cn('flex shrink-0 gap-1', displayLabel && 'mt-5.5')}>
          <ArrayFieldItemButtonsTemplate {...buttonsProps} />
        </div>
      )}
    </div>
  );
}

function BaseInputTemplate(props: BaseInputTemplateProps) {
  const {
    id,
    htmlName,
    value,
    readonly,
    disabled,
    autofocus,
    onBlur,
    onFocus,
    onChange,
    onChangeOverride,
    options,
    schema,
    rawErrors,
    type,
    placeholder,
    required,
  } = props;
  const inputProps = getInputProps(schema, type, options);
  const numeric = inputProps.type === 'number' || inputProps.type === 'integer';
  const inputValue = numeric ? (value || value === 0 ? value : '') : (value ?? '');
  const handleChange = ({ target }: ChangeEvent<HTMLInputElement>) => onChange(target.value === '' ? options.emptyValue : target.value);
  return (
    <Input
      id={id}
      name={htmlName || id}
      placeholder={placeholder}
      required={required}
      readOnly={readonly}
      disabled={disabled}
      autoFocus={autofocus}
      value={inputValue}
      {...inputProps}
      aria-invalid={rawErrors !== undefined && rawErrors.length > 0 ? true : undefined}
      onChange={onChangeOverride ?? handleChange}
      onBlur={({ target }: FocusEvent<HTMLInputElement>) => onBlur(id, target.value)}
      onFocus={({ target }: FocusEvent<HTMLInputElement>) => onFocus(id, target.value)}
      aria-describedby={ariaDescribedByIds(id)}
    />
  );
}

function TextareaWidget(props: WidgetProps) {
  const { id, htmlName, options, placeholder, value, required, disabled, readonly, autofocus, onChange, onBlur, onFocus, rawErrors } = props;
  return (
    <Textarea
      id={id}
      name={htmlName || id}
      value={typeof value === 'string' ? value : ''}
      placeholder={placeholder}
      required={required}
      disabled={disabled}
      readOnly={readonly}
      autoFocus={autofocus}
      rows={typeof options.rows === 'number' ? options.rows : undefined}
      aria-invalid={rawErrors !== undefined && rawErrors.length > 0 ? true : undefined}
      onChange={({ target }) => onChange(target.value === '' ? options.emptyValue : target.value)}
      onBlur={({ target }) => onBlur(id, target.value)}
      onFocus={({ target }) => onFocus(id, target.value)}
      aria-describedby={ariaDescribedByIds(id)}
    />
  );
}

/**
 * One choice from an `enum`. A native `<select>` element needs no popover and no inline
 * style. More than one choice uses `CheckboxesWidget`.
 */
function SelectWidget(props: WidgetProps) {
  const { schema, id, htmlName, options, value, required, disabled, readonly, autofocus, onChange, onBlur, onFocus, placeholder } = props;
  if (props.multiple) return <CheckboxesWidget {...props} />;
  const { enumOptions, enumDisabled, emptyValue } = options;
  const format = getOptionValueFormat(options);
  const decode = (raw: string) => enumOptionValueDecoder(raw, enumOptions, format, emptyValue);
  const selected = enumOptionSelectedValue(value, enumOptions, false, format, '');
  return (
    <NativeSelect
      id={id}
      name={htmlName || id}
      className="w-full"
      value={typeof selected === 'string' ? selected : ''}
      required={required}
      disabled={disabled || readonly}
      autoFocus={autofocus}
      onChange={({ target }) => onChange(decode(target.value))}
      onBlur={({ target }) => onBlur(id, decode(target.value))}
      onFocus={({ target }) => onFocus(id, decode(target.value))}
      aria-describedby={ariaDescribedByIds(id)}
    >
      {schema.default === undefined && <NativeSelectOption value="">{placeholder}</NativeSelectOption>}
      {(enumOptions ?? []).map(({ value: option, label }, index) => (
        <NativeSelectOption key={String(option)} value={enumOptionValueEncoder(option, index, format)} disabled={enumDisabled?.includes(option)}>
          {label}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  );
}

function CheckboxWidget(props: WidgetProps) {
  const { schema, id, value, disabled, readonly, label, hideLabel, autofocus, onChange, onBlur, onFocus, required, options, registry, uiSchema } =
    props;
  const DescriptionField = getTemplate('DescriptionFieldTemplate', registry, options);
  const description = options.description ?? schema.description;
  return (
    <div className="grid gap-2">
      <div className="flex items-center gap-2">
        <Checkbox
          id={id}
          checked={value === true}
          required={required && schemaRequiresTrueValue(schema)}
          disabled={disabled || readonly}
          autoFocus={autofocus}
          onCheckedChange={(checked) => onChange(checked === true)}
          onBlur={() => onBlur(id, value)}
          onFocus={() => onFocus(id, value)}
          aria-describedby={ariaDescribedByIds(id)}
        />
        {labelValue(
          <Label htmlFor={id}>
            {label}
            {required && <span aria-hidden="true">*</span>}
          </Label>,
          hideLabel,
        )}
      </div>
      {!hideLabel && description && (
        <DescriptionField id={`${id}__description`} description={description} schema={schema} uiSchema={uiSchema} registry={registry} />
      )}
    </div>
  );
}

/**
 * More than one choice from an `enum`: a group of shadcn/ui checkboxes. The label of the
 * field names the group, and each checkbox has its own label.
 */
function CheckboxesWidget(props: WidgetProps) {
  const { id, htmlName, disabled, options, value, autofocus, readonly, onChange, onBlur, onFocus, rawErrors } = props;
  const { inline = false, enumOptions = [], enumDisabled, emptyValue } = options;
  const format = getOptionValueFormat(options);
  const selected: unknown[] = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const decode = (raw: string) => enumOptionValueDecoder(raw, enumOptions, format, emptyValue);
  const invalid = rawErrors !== undefined && rawErrors.length > 0 ? true : undefined;
  return (
    <div
      id={id}
      role="group"
      aria-labelledby={labelId(id)}
      aria-describedby={ariaDescribedByIds(id)}
      className={cn('flex gap-x-6 gap-y-2', inline ? 'flex-row flex-wrap' : 'flex-col')}
    >
      {enumOptions.map((option, index) => {
        const encoded = enumOptionValueEncoder(option.value, index, format);
        const itemId = optionId(id, index);
        const itemDisabled = Array.isArray(enumDisabled) && enumDisabled.includes(option.value);
        return (
          <div key={String(option.value)} className="flex items-center gap-2">
            <Checkbox
              id={itemId}
              name={htmlName || id}
              value={encoded}
              checked={enumOptionsIsSelected(option.value, selected)}
              disabled={disabled || itemDisabled || readonly}
              autoFocus={autofocus && index === 0}
              aria-invalid={invalid}
              onCheckedChange={(checked) =>
                onChange(
                  checked === true
                    ? enumOptionsSelectValue(index, selected, enumOptions)
                    : enumOptionsDeselectValue(index, selected, enumOptions),
                )
              }
              onBlur={() => onBlur(id, decode(encoded))}
              onFocus={() => onFocus(id, decode(encoded))}
            />
            <Label htmlFor={itemId} className="font-normal">
              {option.label}
            </Label>
          </div>
        );
      })}
    </div>
  );
}

function SubmitButton({ uiSchema }: SubmitButtonProps) {
  const { submitText, norender, props: buttonProps = {} } = getSubmitButtonOptions(uiSchema);
  if (norender) return null;
  return (
    <Button type="submit" {...buttonProps}>
      {submitText}
    </Button>
  );
}

function iconButton(icon: ReactNode, title: TranslatableString, variant: 'outline' | 'destructive' = 'outline') {
  return function IconButton({ registry, onClick, disabled, id, className }: IconButtonProps) {
    const text = registry.translateString(title);
    return (
      <Button type="button" variant={variant} size="icon-sm" id={id} className={className} title={text} aria-label={text} onClick={onClick} disabled={disabled}>
        {icon}
      </Button>
    );
  };
}

export const formTheme: ThemeProps = {
  templates: {
    ArrayFieldTemplate,
    ArrayFieldItemTemplate,
    FieldTemplate,
    TitleFieldTemplate,
    DescriptionFieldTemplate,
    FieldErrorTemplate,
    FieldHelpTemplate,
    BaseInputTemplate,
    ButtonTemplates: {
      SubmitButton,
      AddButton: iconButton(<PlusIcon />, TranslatableString.AddButton),
      CopyButton: iconButton(<CopyIcon />, TranslatableString.CopyButton),
      MoveDownButton: iconButton(<ArrowDownIcon />, TranslatableString.MoveDownButton),
      MoveUpButton: iconButton(<ArrowUpIcon />, TranslatableString.MoveUpButton),
      RemoveButton: iconButton(<XIcon />, TranslatableString.RemoveButton, 'destructive'),
      ClearButton: iconButton(<XIcon />, TranslatableString.ClearButton),
    },
  },
  widgets: {
    TextareaWidget,
    SelectWidget,
    CheckboxWidget,
    CheckboxesWidget,
  },
};

/** The form of react-jsonschema-form with the shadcn/ui theme. */
export const ThemedForm = withTheme(formTheme);
